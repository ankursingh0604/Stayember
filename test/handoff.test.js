// End-to-end check of the main promise: when the main model runs out partway through
// work, a backup carries on with the same work straight away, keeping what was done.
// Runs through the real local server and task runner with fake models that stream
// slowly, like real ones.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createApp } from "../src/server.js";
import { connectedStore, streamingModel as model, freeList as free, sleep } from "./helpers.js";

async function start(providers) {
  const store = connectedStore();
  const app = createApp({ store, providers, port: 0, autoStartTasks: false });
  const port = await app.listen(0);
  const base = `http://127.0.0.1:${port}`;
  const post = (p, body) => fetch(base + p, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  return { app, store, base, post };
}

test("task: limit runs out between steps and mid-reply; backups carry on at once and nothing is lost", async (t) => {
  const seen = [];
  const onCall = (name, req, n) => seen.push({ name, at: Date.now(), last: req.messages.at(-1).content, prev: req.messages.at(-2) });
  // ChatGPT: plan + part 1, then out of usage. GLM: part 2, then runs out halfway through part 3.
  const providers = {
    openai: { ...model("ChatGPT", { outAfterCalls: 2, onCall }), freshAccount: async (a) => a },
    openrouter: (() => {
      const glm = model("GLM", { cutCall: 1, cutAfterWords: 4, onCall });
      const gemma = model("Gemma", { onCall });
      return { ...free(), stream: (a, req, o) => (req.model.startsWith("z-ai") ? glm : gemma).stream(a, req, o) };
    })(),
  };
  const s = await start(providers);
  t.after(() => s.app.close());

  const { task } = await (await s.post("/api/tasks", { goal: "Write a 4-part report" })).json();
  const t0 = Date.now();
  s.app.tasks.kick();
  let done;
  for (let i = 0; i < 200; i++) {
    done = await (await fetch(`${s.base}/api/tasks/${task.id}`)).json();
    if (!["queued", "running"].includes(done.status)) break;
    await sleep(25);
  }
  const ms = Date.now() - t0;

  assert.equal(done.status, "done");
  // Every part kept, each by the model that wrote it, in order.
  assert.deepEqual(
    done.steps.map((st) => st.output),
    [
      "Part 1 written by ChatGPT with several words of detail here.",
      "Part 2 written by GLM with several words of detail here.",
      "Part 3 written by Gemma finished the cut-off part.",
      "Part 4 written by Gemma with several words of detail here.",
    ],
  );
  // Part 1 was not redone after the switch.
  assert.equal(seen.filter((c) => /Now do step 1/.test(c.last)).length, 1);
  // GLM's part 2 prompt included ChatGPT's part 1 (the context moved over).
  assert.match(seen.find((c) => c.name === "GLM" && /Now do step 2/.test(c.last)).last, /Part 1 written by ChatGPT/);
  // Gemma was handed GLM's half-written part 3 and asked to finish it.
  const handoff = seen.find((c) => c.name === "Gemma" && /Continue it exactly/.test(c.last));
  assert.equal(handoff.prev.content, "Part 3 written by"); // GLM ran out after 4 words
  // "Instantly": the whole job, both switches included, took well under a second of
  // Stayember's own time (the fake models stream for about 5 ms a word).
  assert.ok(ms < 2000, `took ${ms} ms`);
  if (process.env.STAYEMBER_SHOW_TIMES) console.log(`whole task: ${ms} ms`);
  for (const [a, b] of [["ChatGPT", "GLM"], ["GLM", "Gemma"]]) {
    const lastA = seen.filter((c) => c.name === a).at(-1).at;
    const firstB = seen.find((c) => c.name === b).at;
    assert.ok(firstB - lastA < 200, `${a} -> ${b} gap ${firstB - lastA} ms`);
    if (process.env.STAYEMBER_SHOW_TIMES) console.log(`${a} -> ${b}: ${firstB - lastA} ms`);
  }
  assert.ok(done.log.some((l) => /ran out mid-reply/.test(l.text)));
  assert.ok(done.log.some((l) => /continued on/.test(l.text)));
});

test("chat: a reply cut off mid-way is finished by the next model, text kept on screen", async (t) => {
  const providers = {
    openai: { ...model("ChatGPT", { cutCall: 0, cutAfterWords: 5 }), freshAccount: async (a) => a },
    openrouter: { ...free(), ...model("GLM") },
  };
  const s = await start(providers);
  t.after(() => s.app.close());
  const res = await s.post("/api/chat", { text: "hello" });
  const ev = (await res.text()).trim().split("\n").map((l) => JSON.parse(l));
  assert.ok(ev.some((e) => e.type === "handoff" && e.from === "ChatGPT · gpt-x"));
  assert.ok(!ev.some((e) => e.type === "reset"), "the text already shown is not thrown away");
  const shown = ev.filter((e) => e.type === "delta").map((e) => e.text).join("");
  const msg = ev.at(-1).message;
  assert.equal(msg.content, "Chat reply from ChatGPT that GLM finished the cut-off part.");
  assert.equal(shown, msg.content);
  assert.equal(msg.continuedFrom, "ChatGPT · gpt-x");
});

test("chat: when three models in a row stop mid-reply, the fourth still finishes it", async (t) => {
  const cut = (name) => model(name, { cutCall: 0, cutAfterWords: 3 });
  const or = { "z-ai/glm-5.3:free": cut("GLM"), "google/gemma-4:free": cut("Gemma"), "qwen/q:free": model("Qwen") };
  const providers = {
    openai: { ...cut("ChatGPT"), freshAccount: async (a) => a },
    openrouter: { ...free(), listFreeModels: async () => Object.keys(or).map((id) => ({ id, name: id, tools: true })), stream: (a, req, o) => or[req.model].stream(a, req, o) },
  };
  const s = await start(providers);
  t.after(() => s.app.close());
  s.store.update((st) => (st.settings.backupCount = 3));
  const events = (await (await s.post("/api/chat", { text: "hi" })).text()).trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(events.filter((e) => e.type === "handoff").length, 3);
  assert.equal(events.at(-1).type, "done");
  assert.match(events.at(-1).message.content, /Qwen finished the cut-off part/);
});
