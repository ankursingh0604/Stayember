// Background tasks: the user gives a goal, Stayember plans it into steps and works through
// them on its own, saving after every step. It keeps going while the user is away.
// If the main account runs out, the engine switches to a backup model mid-task; if
// every model is out, the task waits and resumes by itself when one is available.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { continuationMessages, joinContinuation, whenText } from "./engine.js";

const MAX_STEPS = 10;
const MAX_ATTEMPTS = 4;
const CONTEXT_BUDGET = 40_000; // characters of earlier step output sent with each step

const SYSTEM = `You are working on a task on your own while the user is away. Do the work fully and carefully; don't ask the user questions, make reasonable choices and state them. Never invent facts, sources, numbers or quotes: if something is unknown, say so plainly.`;

export function parsePlan(text) {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start >= 0 && end > start) {
    try {
      const obj = JSON.parse(text.slice(start, end + 1));
      const steps = (obj.steps || [])
        .map((s) => (typeof s === "string" ? { title: s, instructions: "" } : { title: String(s.title || "").trim(), instructions: String(s.instructions || "").trim() }))
        .filter((s) => s.title);
      if (steps.length) return steps.slice(0, MAX_STEPS);
    } catch {}
  }
  // Fall back to a numbered or bulleted list.
  const lines = text
    .split("\n")
    .map((l) => l.replace(/^\s*(\d+[.)]|[-*])\s+/, "").trim())
    .filter((l, i, all) => l && /^\s*(\d+[.)]|[-*])\s+/.test(text.split("\n")[i] || ""));
  return lines.slice(0, MAX_STEPS).map((title) => ({ title, instructions: "" }));
}

// Earlier step outputs, newest kept in full first, older ones shortened to fit the budget.
export function workSoFar(steps) {
  const done = steps.filter((s) => s.status === "done");
  let budget = CONTEXT_BUDGET;
  const parts = [];
  for (let i = done.length - 1; i >= 0; i--) {
    const s = done[i];
    let out = s.output || "";
    if (out.length > budget) out = `${out.slice(0, Math.max(500, budget))}\n[…shortened]`;
    budget = Math.max(0, budget - out.length);
    parts.unshift(`### ${s.title}\n${out}`);
  }
  return parts.join("\n\n");
}

export class TaskRunner {
  constructor(store, engine, { now = () => Date.now(), outputDir, autoStart = true } = {}) {
    this.store = store;
    this.engine = engine;
    this.now = now;
    this.outputDir = outputDir || path.join(store.dir, "tasks");
    this.busy = false;
    this.controller = null;
    // A task that was running when the app closed picks up where it left off.
    store.update((s) => {
      for (const t of s.tasks) if (t.status === "running") t.status = "queued";
    });
    if (autoStart) {
      this.timer = setInterval(() => this.kick(), 15_000);
      this.timer.unref?.();
      setImmediate(() => this.kick());
    }
  }

  stop() {
    clearInterval(this.timer);
    this.controller?.abort();
  }

  list() {
    return this.store.state.tasks.map(({ id, goal, status, createdAt, updatedAt, nextTryAt, steps, error, log, files }) => ({
      id,
      goal,
      status,
      createdAt,
      updatedAt,
      nextTryAt,
      error,
      files: files?.length || 0,
      progress: steps.length ? `${steps.filter((s) => s.status === "done").length}/${steps.length}` : null,
      done: steps.filter((s) => s.status === "done").length,
      total: steps.length,
      current: steps.find((s) => s.status !== "done")?.title || null,
      last: log?.length ? { text: log[log.length - 1].text, at: log[log.length - 1].at, model: log[log.length - 1].model, provider: log[log.length - 1].provider || null, modelId: log[log.length - 1].modelId || null } : null,
    }));
  }

  get(id) {
    return this.store.state.tasks.find((t) => t.id === id) || null;
  }

  create(goal, files = []) {
    const task = {
      id: crypto.randomUUID(),
      goal,
      ...(files.length ? { files } : {}),
      status: "queued",
      createdAt: this.now(),
      updatedAt: this.now(),
      plan: null,
      steps: [],
      result: null,
      log: [],
      nextTryAt: null,
      error: null,
    };
    this.store.update((s) => s.tasks.unshift(task));
    setImmediate(() => this.kick());
    return task;
  }

  edit(id, fn) {
    let out;
    this.store.update((s) => {
      const t = s.tasks.find((x) => x.id === id);
      if (!t) throw new Error("Task not found");
      fn(t);
      t.updatedAt = this.now();
      out = t;
    });
    return out;
  }

  note(id, text, model, target) {
    this.edit(id, (t) => {
      t.log.push({ at: this.now(), text, model: model || null, ...(target ? { provider: target.provider, modelId: target.model } : {}) });
      if (t.log.length > 300) t.log.splice(0, t.log.length - 300);
    });
  }

  pause(id) {
    const t = this.edit(id, (t) => {
      if (["queued", "running", "waiting"].includes(t.status)) t.status = "paused";
    });
    if (this.currentId === id) this.controller?.abort();
    return t;
  }

  resume(id) {
    const t = this.edit(id, (t) => {
      if (["paused", "waiting", "failed"].includes(t.status)) {
        t.status = "queued";
        t.nextTryAt = null;
        t.error = null;
        for (const s of t.steps) if (s.status === "failed") (s.status = "todo"), (s.attempts = 0);
      }
    });
    setImmediate(() => this.kick());
    return t;
  }

  remove(id) {
    if (this.currentId === id) this.controller?.abort();
    this.store.update((s) => {
      s.tasks = s.tasks.filter((t) => t.id !== id);
    });
  }

  nextTask() {
    const now = this.now();
    // Oldest first.
    return [...this.store.state.tasks]
      .reverse()
      .find((t) => t.status === "queued" || (t.status === "waiting" && (t.nextTryAt || 0) <= now));
  }

  async kick() {
    if (this.busy) return;
    const task = this.nextTask();
    if (!task) return;
    this.busy = true;
    this.currentId = task.id;
    this.controller = new AbortController();
    try {
      await this.work(task.id, this.controller.signal);
    } finally {
      this.busy = false;
      this.currentId = null;
      this.controller = null;
    }
    // Go straight on to the next task, if any.
    if (this.nextTask()) setImmediate(() => this.kick());
  }

  async ask(id, messages, signal) {
    const { files, goal } = this.get(id);
    // Every step gets the attached files. The goal is the topic, so notes on a long file
    // are taken once and reused by the later steps.
    const first = messages.findIndex((m) => m.role === "user");
    const request = files?.length ? { messages: messages.map((m, i) => (i === first ? { ...m, files } : m)), topic: goal } : { messages };
    const r = await this.engine.complete(request, { signal });
    return r;
  }

  // Runs one model call with retries. Returns null when the task should stop for now.
  // If a model stops mid-reply, the text it wrote is kept (also across waits and
  // restarts) and the next model is asked to continue it, so no work is lost.
  async attempt(id, what, messages, signal, onDone) {
    let refused = 0; // times a reply was cut off without that model going to rest
    let parts = 1; // some models, the free online one above all, write only so much at once
    for (;;) {
      const t = this.get(id);
      if (!t || t.status !== "running") return null;
      const carry = t.carry?.what === what ? { writers: [t.carry.label], ...t.carry } : null; // older versions saved no list
      try {
        const r = await this.ask(id, carry ? continuationMessages(messages, carry.text) : messages, signal);
        if (r.took) this.note(id, `${what}: ${r.took.label} ${r.took.limit ? "ran out" : "didn't answer"}, so ${r.label} took over.`, r.label, r.target);
        if (carry) {
          r.content = joinContinuation(carry.text, r.content);
          // Everyone who wrote a part before, in order.
          const before = carry.writers.at(-1) === r.label ? carry.writers.slice(0, -1) : carry.writers;
          if (before.length) r.continuedFrom = before.join(" → ");
          if (carry.label !== r.label) this.note(id, `${what}: continued on ${r.label} from where ${carry.label} stopped.`, r.label, r.target);
        }
        if (r.finish_reason === "length" && r.content.trim() && parts++ < 6) {
          const writers = [...(r.continuedFrom?.split(" → ") || []), r.label];
          this.edit(id, (t) => (t.carry = { what, text: r.content, label: r.label, writers }));
          this.note(id, `${what}: longer than ${r.label} writes at once, so the rest follows in another part.`, r.label, r.target);
          continue;
        }
        this.edit(id, (t) => delete t.carry);
        onDone(r);
        return r;
      } catch (err) {
        if (signal.aborted) return null;
        if (err.partial && !["limit", "auth", "transient"].includes(err.kind)) refused++;
        if (err.partial && refused < 3 && err.partialContent) {
          const text = (carry?.text ? joinContinuation(carry.text, err.partialContent) : err.partialContent);
          const label = err.partialLabel || "the model";
          const writers = carry?.writers || [];
          this.edit(id, (t) => (t.carry = { what, text, label, writers: writers.at(-1) === label ? writers : [...writers, label] }));
          this.note(id, `${what}: ${err.partialLabel || "the model"} ${err.kind === "limit" ? "ran out" : "stopped"} mid-reply. Handing the same reply to the next model to finish.`);
          continue;
        }
        if (err.kind === "out") {
          this.edit(id, (t) => {
            t.status = "waiting";
            t.nextTryAt = err.nextTryAt;
          });
          this.note(id, `${err.limit ? "Every model is out of usage" : "No model can answer right now"}. Waiting until ${whenText(err.nextTryAt, this.now())}, then continuing.`);
          return null;
        }
        if (err.partial && refused < 3) {
          this.note(id, `${what}: the model stopped mid-reply. Retrying on another model.`);
          continue;
        }
        let attempts = 0;
        this.edit(id, (t) => {
          t.attempts = (t.attempts || 0) + 1;
          attempts = t.attempts;
        });
        this.note(id, `${what} failed: ${err.message}`);
        if (attempts >= MAX_ATTEMPTS) {
          this.edit(id, (t) => {
            t.status = "failed";
            t.error = err.message;
          });
          return null;
        }
      }
    }
  }

  async work(id, signal) {
    this.edit(id, (t) => {
      t.status = "running";
      t.nextTryAt = null;
    });
    const task = () => this.get(id);

    if (!task().plan) {
      this.note(id, "Planning the task.");
      const r = await this.attempt(
        id,
        "Planning",
        [
          { role: "system", content: SYSTEM },
          {
            role: "user",
            content: `Task:\n${task().goal}\n\nBreak this task into 2 to ${MAX_STEPS} steps that together finish it. Reply with only JSON in this shape: {"steps":[{"title":"short step name","instructions":"what to do in this step"}]}`,
          },
        ],
        signal,
        (r) => {
          const steps = parsePlan(r.content);
          this.edit(id, (t) => {
            t.plan = r.content;
            t.attempts = 0;
            t.steps = (steps.length ? steps : [{ title: "Do the task", instructions: t.goal }]).map((s) => ({
              ...s,
              status: "todo",
              output: null,
              model: null,
            }));
          });
          this.note(id, `Planned ${task().steps.length} steps.`, r.label, r.target);
        },
      );
      if (!r) return;
    }

    for (let i = 0; i < task().steps.length; i++) {
      const step = task().steps[i];
      if (step.status === "done") continue;
      const plan = task().steps.map((s, n) => `${n + 1}. ${s.title}`).join("\n");
      const r = await this.attempt(
        id,
        `Step ${i + 1}`,
        [
          { role: "system", content: SYSTEM },
          {
            role: "user",
            content: `Task:\n${task().goal}\n\nPlan:\n${plan}\n\nWork done so far:\n${workSoFar(task().steps) || "(nothing yet)"}\n\nNow do step ${i + 1}: ${step.title}\n${step.instructions}\n\nWrite the complete result of this step, and only of this step: the earlier ones are saved already, so don't repeat them.`,
          },
        ],
        signal,
        (r) => {
          this.edit(id, (t) => {
            Object.assign(t.steps[i], { status: "done", output: r.content, model: r.label, provider: r.target?.provider, modelId: r.target?.model, exact: r.exact || null, ...(r.continuedFrom ? { continuedFrom: r.continuedFrom } : {}) });
            t.attempts = 0;
          });
          this.note(id, `Finished step ${i + 1}: ${step.title}`, r.label, r.target);
        },
      );
      if (!r) return;
    }

    if (!task().result) {
      const r = await this.attempt(
        id,
        "Final answer",
        [
          { role: "system", content: SYSTEM },
          {
            role: "user",
            content: `Task:\n${task().goal}\n\nWork done:\n${workSoFar(task().steps)}\n\nUsing the work above, write the finished result of the task for the user. Keep everything important from the steps.`,
          },
        ],
        signal,
        (r) => {
          this.edit(id, (t) => {
            t.result = { content: r.content, model: r.label, provider: r.target?.provider, modelId: r.target?.model, exact: r.exact || null, ...(r.continuedFrom ? { continuedFrom: r.continuedFrom } : {}) };
            t.status = "done";
            t.attempts = 0;
          });
          this.note(id, "Task finished.", r.label, r.target);
          this.saveFile(id);
        },
      );
      if (!r) return;
    } else {
      this.edit(id, (t) => (t.status = "done"));
    }
  }

  // Writes the finished task to a Markdown file the user can open.
  saveFile(id) {
    const t = this.get(id);
    fs.mkdirSync(this.outputDir, { recursive: true });
    const lines = [`# ${t.goal.split("\n")[0].slice(0, 120)}`, "", t.result.content, "", "---", "", "## Steps", ""];
    t.steps.forEach((s, i) => lines.push(`### ${i + 1}. ${s.title}`, `_Done by ${s.model}_`, "", s.output || "", ""));
    const file = path.join(this.outputDir, `${new Date(t.createdAt).toISOString().slice(0, 10)}-${t.id.slice(0, 8)}.md`);
    fs.writeFileSync(file, lines.join("\n"));
    this.edit(id, (x) => (x.file = file));
    return file;
  }
}
