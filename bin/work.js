// `stayember` in a folder: say what you want, watch it work, and approve each change.
// The work itself happens in the local Stayember server (src/work/runner.js); this file is
// what you see and type.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { defaultDataDir } from "../src/store.js";
import { nearlyOut } from "../public/usage.js";

const tty = !!(process.stdin.isTTY && process.stdout.isTTY);

// Model replies, file contents and command output can hold control codes that move the
// cursor or hide text. They are shown as a mark instead, so what you approve is what you see.
export const safe = (s) => String(s ?? "").replace(/\r\n/g, "\n").replace(/\t/g, "    ").replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g, "�");

const HELP = (c) => `${c.bold("While you work")}
  just type          say what you want done (end a line with \\ to keep writing)
  Ctrl+C             stop the current work, twice to leave
  /auto              change files without asking each time (commands still ask), again to turn off
  /undo              put back the files the last request changed
  /pickup            carry on what you were doing in Claude Code in this folder
  /review            what a backup did while your main model was out: have it checked, or undo it
  /new               start fresh      /history   earlier work here      /open <n>   carry on with it
  /status            which model is in use and what is resting
  /use <account> [model]   change the main model
  /effort [level]    how hard the main model thinks
  /quit              leave

${c.bold("When asked")}
  y   yes            n   no            a   yes, and don't ask again for this
  or type what to do instead`;

// Lines the user types. A paste of several lines counts as one message.
class Input {
  constructor() {
    this.rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: tty, historySize: 200 });
    this.queue = [];
    this.waiting = null;
    this.closed = false;
    this.burst = null;
    this.rl.on("line", (l) => {
      if (!tty) return this.#give(l);
      this.burst = this.burst === null ? l : `${this.burst}\n${l}`;
      clearTimeout(this.timer);
      this.timer = setTimeout(() => {
        const text = this.burst;
        this.burst = null;
        this.#give(text);
      }, 40);
    });
    this.rl.on("close", () => {
      this.closed = true;
      if (this.burst !== null) (clearTimeout(this.timer), this.#give(this.burst), (this.burst = null));
      this.waiting?.(null);
      this.waiting = null;
    });
  }
  #give(l) {
    if (this.waiting) {
      const w = this.waiting;
      this.waiting = null;
      w(l);
    } else this.queue.push(l);
  }
  // fresh: only something typed after the question was shown can answer it.
  next(prompt, { fresh = false, signal } = {}) {
    if (!(fresh && tty) && this.queue.length) {
      const l = this.queue.shift();
      process.stdout.write(`${prompt}${l}\n`);
      return Promise.resolve(l);
    }
    if (this.closed || signal?.aborted) return Promise.resolve(null);
    this.rl.setPrompt(prompt);
    this.rl.prompt();
    return new Promise((resolve) => {
      this.waiting = resolve;
      signal?.addEventListener("abort", () => {
        if (this.waiting !== resolve) return;
        this.waiting = null;
        resolve(null);
      }, { once: true });
    });
  }
}

export async function cmdWork(args, { api, base, ensureServer, c, out, fail, version, clock, soon, commands, pickup = false }) {
  await ensureServer();
  let key = "";
  try {
    key = fs.readFileSync(path.join(defaultDataDir(), "work-key"), "utf8").trim();
  } catch {}
  const call = async (what, body, { signal } = {}) => {
    const res = await fetch(`${base}/api/work/${what}`, { method: "POST", signal, headers: { "Content-Type": "application/json", "X-Stayember-Work": key }, body: JSON.stringify(body) });
    if (res.ok && res.headers.get("content-type")?.includes("ndjson")) return res;
    const data = await res.json().catch(() => ({}));
    if (res.ok) return data;
    if (res.status === 404 && data.error === "Not found") throw new Error("Stayember in the background is an older version. Run `stayember stop`, then `stayember` again.");
    if (res.status === 403) throw new Error("Stayember in the background uses another data folder. Run `stayember stop`, then `stayember` again.");
    throw new Error(data.error || `Stayember answered ${res.status}`);
  };

  const cwd = process.cwd();
  const again = ["--continue", "-c", "--last"].includes(args[0]);
  const picking = pickup ? args.join(" ").trim() : null; // words after "stayember pickup"
  let first = pickup ? "" : (again ? args.slice(1) : args).join(" ").trim();
  let place = await call("open", { cwd });
  const input = new Input();
  const { rl } = input;
  const leave = () => (rl.close(), undefined);

  out(`${c.magenta("◆ Stayember")} ${c.dim(`v${version}`)}  ${c.dim(safe(place.root))}`);
  if (!place.trusted) {
    out(place.broad
      ? c.yellow("\nThis folder holds much more than one project. It's better to go into a project folder first, for example: cd ") + c.yellow(path.join("Documents", "my-project"))
      : "\nStayember will read files in this folder and send what it reads to your AI models.\nIt asks before it changes a file or runs a command. Only say yes if you trust what is in here.");
    const a = await input.next(`Work here? ${c.dim("(y/n)")} `, { fresh: true });
    if (!/^y(es)?$/i.test((a || "").trim())) return leave();
    if (!place.broad) place = await call("open", { cwd, trust: true });
  }

  const { chain } = await api("GET", "/api/chain?work=1");
  if (!chain.length) {
    fail("No connected model can work with files yet. Connect one first, for example:\n  stayember connect chatgpt     ChatGPT Plus or Pro\n  stayember connect claude      your Claude plan\n  stayember connect gemini      free key");
    return leave();
  }
  const [main, ...rest] = chain;
  out(c.dim(`${main.label}${rest.length ? `, then ${rest.map((t) => t.label).join(", ")} if it runs out` : ". No backup is connected, so work waits when it runs out"}`));
  if (main.provider === "local") out(c.yellow("The model on this computer is small and makes more mistakes with files. Check its changes closely"));
  if (!pickup) out(c.dim("Say what you want done. /help lists commands, Ctrl+C stops"));

  let id = null;
  let queued = null; // something to do first, before the user types
  let bell = null; // tells the user when the main model is back
  let offered = ""; // what the user said "later" to
  const leftover = again ? null : place.sessions.find((s) => s.unchecked?.some((k) => k !== `${main.provider} ${main.model || ""}`)); // a backup's work nobody looked at
  async function show(sid) {
    const s = await call("session", { id: sid });
    id = s.id;
    for (const m of s.talk) {
      const t = safe(m.content);
      out(`${m.role === "user" ? c.green("› ") : ""}${t.length > 500 ? `${t.slice(0, 500)}…` : t}`);
    }
    out(c.dim(`Carrying on with "${safe(s.title)}"`));
  }

  // ---------------------------------------------------------------- picking up from Claude Code
  const short = (t, max) => {
    const one = safe(t).replace(/\s+/g, " ").trim();
    return one.length > max ? `${one.slice(0, max)}…` : one;
  };
  const when = (t) => {
    const min = Math.round((Date.now() - t) / 60_000);
    return min < 1 ? "just now" : min < 60 ? `${min} min ago` : min < 60 * 24 ? `${Math.round(min / 60)} h ago` : new Date(t).toLocaleDateString([], { month: "short", day: "numeric" });
  };
  const stopText = (s) =>
    s.stopped.kind === "limit" ? `Claude's limit was reached${s.stopped.text ? ` (${short(s.stopped.text, 120)})` : ""}`
    : s.stopped.kind === "error" ? `Claude stopped with an error (${short(s.stopped.text, 120)})`
    : s.stopped.kind === "cut" ? "It stopped before Claude had finished"
    : "Claude had finished its last reply";

  // Finds the Claude Code session, shows what was understood of it and asks before going on.
  // Returns true when there is work to carry on. words: what to do, if the user said it already.
  async function pickUp(words = "") {
    let { sessions, unread, elsewhere } = await call("claude", { cwd, env: process.env });
    if (!sessions.length) {
      fail(unread ? "Stayember couldn't read the Claude Code session in this folder. Start with your own words instead: run `stayember` and say what was being done" : "There is no Claude Code session in this folder");
      if (elsewhere.length) out(`Recent ones are in:\n${elsewhere.map((e) => `  ${safe(e.path)}  ${c.dim(when(e.at))}`).join("\n")}\n${c.dim("Go into that folder and run stayember pickup there")}`);
      return false;
    }
    let s = sessions[0];
    let list = null;
    for (;;) {
      out(`\n${c.bold("Your Claude Code session")} ${c.dim(when(s.at))}`);
      out(`  You asked    ${short(s.asked, 300)}`);
      if (s.said) out(`  Claude said  ${short(s.said, 300)}`);
      if (s.changed.length) out(`  Changed      ${s.changed.slice(0, 8).map(safe).join(", ")}${s.changed.length > 8 ? ` and ${s.changed.length - 8} more` : ""}`);
      out(`  Stopped      ${stopText(s)}`);
      const missing = [s.left.pictures && `${s.left.pictures} picture${s.left.pictures === 1 ? "" : "s"}`, s.left.keys && "passwords and keys"].filter(Boolean);
      if (missing.length) out(c.dim(`  Left out     ${missing.join(", ")}`));
      if (s.already) out(c.yellow(`You already picked this up. ${s.already.title ? `"${safe(s.already.title)}" goes` : "It goes"} on from where it stopped here`));
      else out(c.dim(`The session goes to ${main.label}${rest.length ? `, and to ${rest.map((t) => t.label).join(", ")} if that is out` : ""}. Claude Code's own copy stays as it is`));

      const more = list ? list.length > 1 : true;
      const a = ((await input.next(`${c.yellow("Carry on with this?")} ${c.dim(`(y/n${more ? ", o = another session" : ""}, or type what to do)`)} `, { fresh: true })) ?? "n").trim();
      if (/^n(o)?$/i.test(a)) return false;
      if (/^o$/i.test(a) && more) {
        list ||= (await call("claude", { cwd, env: process.env, all: true })).sessions;
        if (list.length < 2) {
          out(c.dim("There is no other session in this folder"));
          continue;
        }
        list.forEach((x, i) => out(`${c.dim(String(i + 1).padStart(2))}  ${short(x.asked, 70)}  ${c.dim(when(x.at))}`));
        const n = Number(((await input.next("Which one? ", { fresh: true })) || "").trim());
        if (list[n - 1]) s = list[n - 1];
        else out(c.yellow("There is no session with that number"));
        continue;
      }
      if (!a) continue;
      if (!/^y(es)?$/i.test(a)) words = a;
      break;
    }
    // Claude Code can go on by itself at the reset. Two models changing the same files at once
    // would ruin both pieces of work.
    while (s.open) {
      out(c.yellow("This session is still open in Claude Code, which may carry on by itself when the limit resets. Close it there first, so the two don't change the same files"));
      const a = ((await input.next(`${c.yellow("Closed it?")} ${c.dim("(Enter = check again, s = go on anyway, n = stop)")} `, { fresh: true })) ?? "n").trim();
      if (/^n(o)?$/i.test(a)) return false;
      if (/^s$/i.test(a)) break;
      const now = (await call("claude", { cwd, env: process.env, all: true })).sessions.find((x) => x.id === s.id);
      if (now) s = now;
    }
    if (s.already) await show(s.already.id);
    else ({ id } = await call("pickup", { cwd, claudeId: s.id, env: process.env }));
    if (words) queued = { text: words };
    else if (s.already) await review();
    else if (s.stopped.kind) queued = { carryOn: true };
    else out(c.dim("Say what you want done next"));
    return true;
  }

  // ---------------------------------------------------------------- a backup's work
  async function review({ asked = false } = {}) {
    clearTimeout(bell);
    if (asked && !id && leftover) await show(leftover.id);
    const { work } = id ? await call("unchecked", { id }) : {};
    if (!work) return asked ? out(c.dim("No backup has done anything here that is still unchecked")) : undefined;
    const by = work.by.map(safe).join(" and ");
    const did = [work.files.length && `changed ${work.files.length} file${work.files.length === 1 ? "" : "s"}`, work.commands.length && `ran ${work.commands.length} command${work.commands.length === 1 ? "" : "s"}`].filter(Boolean).join(" and ");
    if (!asked) {
      if (!work.ready) return waitForMain(work);
      const same = JSON.stringify([work.files.map((f) => [f.shown, f.diff]), work.commands]);
      if (same === offered) return;
      offered = same;
    }
    say(`${c.magenta("◆")} ${work.ready ? `${work.main} is back. ` : ""}While your main model was out, ${by} ${did}`);
    for (const f of work.files) out(`  ${safe(f.shown)}  ${f.gone ? c.red("deleted") : `${f.isNew ? `${c.green("new")} ` : ""}${c.green(`+${f.added}`)} ${c.red(`-${f.removed}`)}`}${f.changedSince ? c.dim("  changed again since") : ""}`);
    for (const x of work.commands.slice(0, 10)) out(`  ${c.dim("$")} ${short(x, 100)}`);
    if (work.commands.length > 10) out(c.dim(`  and ${work.commands.length - 10} more`));
    if (!work.ready) out(c.dim(work.main ? `${work.main} is out${work.until ? ` until ${clock(work.until)}` : ""}, so it can't check this yet` : "Your main model isn't connected, so it can't check this"));
    // Piped input holds the next requests, not an answer to a question nobody expected.
    if (!asked && !tty) return out(c.dim("Type /review to have it checked"));
    const choices = [work.ready && "y", work.files.length && "v = see changes", work.files.length && "u = undo them", "k = keep as is", "Enter = later"].filter(Boolean).join(", ");
    for (;;) {
      const raw = await input.next(`${c.yellow(work.ready ? "Have it checked?" : "What now?")} ${c.dim(`(${choices})`)} `, { fresh: true });
      const a = (raw || "").trim();
      if (/^v$/i.test(a) && work.files.length) {
        for (const f of work.files) (out(`${c.cyan("●")} ${c.bold(safe(f.shown))}`), showDiff(f.diff, Infinity));
        continue;
      }
      if (/^y(es)?$/i.test(a) && work.ready) return request("", { check: true });
      if (/^k$/i.test(a)) return await call("settle", { id }), out(c.dim("Kept as it is"));
      if (/^u$/i.test(a) && work.files.length) {
        const r = await call("settle", { id, putBack: true });
        if (r.restored.length) out(`${c.green("✓")} Put back ${r.restored.map(safe).join(", ")}`);
        if (r.kept.length) out(c.yellow(`Left alone because it changed since: ${r.kept.map(safe).join(", ")}`));
        if (work.commands.length) out(c.dim("What its commands did can't be undone here"));
        return;
      }
      if (!a || /^(n|no|later)$/i.test(a)) {
        out(c.dim("Type /review when you want to come back to this"));
        return work.ready ? undefined : waitForMain(work);
      }
      // Anything longer is the next request, not an answer.
      if (a.length > 2) return void input.queue.unshift(raw);
    }
  }

  // Waits quietly at the prompt, then says once that the main model can check the work.
  function waitForMain(work) {
    if (!tty || !work.until) return;
    const tick = async () => {
      if (Date.now() < work.until) return void (bell = setTimeout(tick, Math.min(30_000, work.until - Date.now() + 500)).unref());
      if (controller || !input.waiting) return;
      const now = (await call("unchecked", { id }).catch(() => ({}))).work;
      if (!now?.ready || controller || !input.waiting) return;
      // Above the prompt, keeping what is typed so far. Drawing the prompt again first goes up
      // as many lines as it had, so that many are added.
      const { rows } = rl.getCursorPos();
      readline.moveCursor(process.stdout, 0, -rows);
      readline.cursorTo(process.stdout, 0);
      readline.clearScreenDown(process.stdout);
      out(`\n${c.magenta("◆")} ${now.main} should be back. Type /review to have it check what ${now.by.map(safe).join(" and ")} did${"\n".repeat(rows)}`);
      rl.prompt(true);
    };
    tick();
  }

  // The window is remembered by the server, so "don't ask again" lasts until you leave.
  const window = crypto.randomUUID();
  let autoEdits = false;
  let controller = null;
  let pressed = 0;
  const onInt = () => {
    if (controller) return controller.abort();
    if (rl.line) return void (rl.write(null, { ctrl: true, name: "e" }), rl.write(null, { ctrl: true, name: "u" }));
    if (Date.now() - pressed < 2000) return leave();
    pressed = Date.now();
    out(c.dim("\nPress Ctrl+C again to leave"));
    rl.prompt();
  };
  rl.on("SIGINT", onInt);
  process.on("SIGINT", onInt); // when there is no keyboard to read from

  // ---------------------------------------------------------------- the screen
  const LOOK = { read_file: "Read", list_files: "Listed", search_files: "Searched for", edit_file: "Edit", write_file: "Write", run_command: "$" };
  let lineStart = true;
  let spin = null;
  const calm = () => {
    if (!spin) return;
    clearInterval(spin);
    spin = null;
    process.stdout.write("\r\x1b[K");
  };
  const busy = (word) => {
    calm();
    if (!tty) return;
    const from = Date.now();
    let n = 0;
    if (!lineStart) process.stdout.write("\n");
    lineStart = true;
    spin = setInterval(() => process.stdout.write(`\r\x1b[K${c.dim(`${"⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏"[n++ % 10]} ${word} ${Math.round((Date.now() - from) / 1000)}s`)}`), 120);
  };
  const say = (s) => {
    calm();
    if (!lineStart) process.stdout.write("\n");
    out(s);
    lineStart = true;
  };
  const text = (t) => {
    calm();
    process.stdout.write(safe(t));
    lineStart = t.endsWith("\n");
  };
  const showDiff = (d, max = 60) => {
    for (const [sign, l] of d.slice(0, max)) {
      const s = `  ${sign === "~" ? `⋯ ${safe(l)}` : `${sign} ${safe(l)}`}`;
      out(sign === "+" ? c.green(s) : sign === "-" ? c.red(s) : c.dim(s));
    }
    if (d.length > max) out(c.yellow(`  ${d.length - max} more lines. Type v to see all of them`));
  };
  const heading = (ev) => {
    const what = safe(ev.what);
    if (ev.tool === "run_command") return `${c.cyan("$")} ${what}`;
    if (ev.tool === "write_file" || ev.tool === "edit_file") return `${c.cyan("●")} ${ev.isNew ? "Create" : "Change"} ${c.bold(what)}`;
    return LOOK[ev.tool] ? c.dim(`● ${LOOK[ev.tool]} ${what}`) : `${c.cyan("●")} ${what}`;
  };

  async function askUser(ev, signal) {
    say(heading(ev));
    if (ev.diff) showDiff(ev.diff);
    if (ev.warn) out(c.yellow(`  ${ev.warn}`));
    const q = { change: "Make this change?", command: "Run this command?", read: "Let it read this?" }[ev.kind] || "Allow this?";
    const always = { change: "a = yes to all changes in this session", command: "a = always run exactly this" }[ev.kind] || "a = don't ask again for this";
    for (;;) {
      const raw = await input.next(`${c.yellow(q)} ${c.dim(`(y/n, ${always})`)} `, { fresh: true, signal });
      if (raw === null) return { allow: false, note: "" };
      const a = raw.trim();
      if (/^y(es)?$/i.test(a)) return { allow: true };
      if (/^n(o)?$/i.test(a)) return { allow: false, note: "" };
      if (/^a(lways)?$/i.test(a)) {
        if (ev.kind === "change" && !ev.warn) {
          autoEdits = true;
          out(c.dim("  Changing files without asking from now on. /auto turns this off"));
        }
        return { allow: true, always: true };
      }
      if (/^v$/i.test(a) && ev.diff) showDiff(ev.diff, Infinity);
      else if (a) return { allow: false, note: a };
    }
  }

  // The server's lines, read ahead so that a closed connection is noticed during a question too.
  async function* events(body, gone) {
    const lines = [];
    let wake = () => {};
    let over = false;
    let error = null;
    (async () => {
      const decoder = new TextDecoder();
      let buf = "";
      try {
        for await (const chunk of body) {
          const parts = (buf + decoder.decode(chunk, { stream: true })).split("\n");
          buf = parts.pop();
          lines.push(...parts.filter((l) => l.trim()));
          wake();
        }
      } catch (e) {
        error = e;
      }
      over = true;
      gone.abort();
      wake();
    })();
    for (;;) {
      while (lines.length) yield JSON.parse(lines.shift());
      if (over) break;
      await new Promise((resolve) => (wake = resolve));
    }
    if (error) throw error;
  }

  // carryOn: go on with picked up work. check: the main model checks what a backup did.
  async function request(words, { carryOn = false, check = false } = {}) {
    clearTimeout(bell);
    controller = new AbortController();
    const { signal } = controller;
    let ended = false;
    busy("Thinking");
    try {
      const res = await call("run", { cwd, id, text: words, carryOn, check, window, autoEdits, env: process.env }, { signal });
      const gone = new AbortController(); // the server closed, so a question on screen has no one to answer to
      for await (const ev of events(res.body, gone)) {
        if (ev.type === "start") id = ev.id;
        else if (ev.type === "using") {
          say(ev.continuing ? c.yellow(`↪ ${ev.label} carries on with the work`) : c.cyan(`● ${ev.label}`) + (ev.role !== "main" ? c.dim("  (backup)") : ""));
          busy("Thinking");
        } else if (ev.type === "text") text(ev.text);
        else if (ev.type === "step") {
          say(heading(ev));
          if (ev.diff) showDiff(ev.diff);
          busy("Working");
        } else if (ev.type === "ask") {
          const a = await askUser(ev, AbortSignal.any([signal, gone.signal]));
          if (gone.signal.aborted && !signal.aborted) out();
          else if (!signal.aborted) await call("answer", { id: ev.id, ...a });
          busy("Working");
        } else if (ev.type === "result") {
          if (ev.output !== undefined) {
            const lines = safe(ev.output).trimEnd().split("\n");
            const tail = lines.slice(-12);
            say(c.dim([...(lines.length > 12 ? [`  … ${lines.length - 12} earlier lines`] : []), ...tail.map((l) => `  ${l.slice(0, 200)}`)].join("\n")));
          }
          if (ev.failed && ev.summary) say(c.red(`  ${safe(ev.summary)}`));
          busy("Thinking");
        } else if (ev.type === "handoff") say(c.yellow(ev.limit ? `⚡ ${ev.from} ran out of usage. Handing the work over` : `⚡ ${ev.from} stopped: ${safe(ev.message).replace(/[.\s]+$/, "")}. Carrying on from there`));
        else if (ev.type === "waiting") say(c.yellow(`⏸ ${ev.limit ? "Every model is out of usage" : "No model can answer right now"}. The work carries on by itself at ${clock(ev.until)}. Keep this window open, or press Ctrl+C to stop`));
        else if (ev.type === "note") say(c.yellow(ev.text));
        else if (ev.type === "done") {
          ended = true;
          const by = ev.exact && [ev.exact.model, ev.exact.effort && (["on", "off"].includes(ev.exact.effort) ? `thinking ${ev.exact.effort}` : `${ev.exact.effort} effort`)].filter(Boolean).join(" · ");
          if (ev.changed.length) say(c.green(`✓ Changed ${ev.changed.map(safe).join(", ")}`) + c.dim("  /undo puts it back"));
          if (by) say(c.dim(`  ${by}`));
        } else if (ev.type === "error") {
          ended = true;
          calm();
          if (!lineStart) out();
          lineStart = true;
          fail(safe(ev.message));
        }
      }
      if (!ended && !signal.aborted) fail("Stayember closed before the work was finished. Say carry on to continue");
    } catch (e) {
      calm();
      if (signal.aborted) say(c.dim("Stopped. What was done so far is kept"));
      else {
        if (!lineStart) out();
        fail(e.cause?.code === "ECONNREFUSED" || /terminated|fetch failed/.test(e.message) ? "Stayember closed before the work was finished. Run `stayember -c` to carry on" : e.message);
      }
    } finally {
      calm();
      if (!lineStart) out();
      lineStart = true;
      controller = null;
    }
    if (!check && id && !input.closed) await review();
  }

  // A word before the next request when the main model's plan is nearly used up. Said again only
  // when 5% more is gone or another limit is the closest one.
  let warned = null;
  async function usageNote() {
    // Never a reason to keep the user waiting.
    const r = await api("GET", "/api/chain?work=1", undefined, { signal: AbortSignal.timeout(1500) }).catch(() => null);
    if (!r) return;
    const main = r.chain.find((t) => t.role === "main");
    const near = main && !main.coolingUntil ? nearlyOut(main.usage, soon) : null;
    if (!near) return void (warned = null);
    const key = `${main.label} ${near.key}`;
    if (warned?.key === key && near.percent < warned.percent + 5) return;
    warned = { key, percent: near.percent };
    out(c.yellow(`${main.label}: ${near.text}`));
  }

  async function command(line) {
    const [cmd, ...rest] = line.slice(1).split(/\s+/);
    if (["quit", "exit", "q"].includes(cmd)) return leave();
    if (cmd === "help") return out(HELP(c));
    if (cmd === "new" || cmd === "clear") return (id = null), out(c.dim("Starting fresh. Files stay as they are"));
    if (cmd === "auto") {
      autoEdits = !autoEdits;
      return out(autoEdits ? c.yellow("Changing files without asking. Commands still ask") : c.dim("Asking before every change"));
    }
    if (cmd === "review") return review({ asked: true });
    if (cmd === "pickup") return void (await pickUp(rest.join(" ").trim()));
    if (cmd === "undo") {
      const r = id ? await call("undo", { id }) : { restored: [], kept: [] };
      if (r.restored.length) out(`${c.green("✓")} Put back ${r.restored.map(safe).join(", ")}`);
      if (r.kept.length) out(c.yellow(`Left alone because it changed since: ${r.kept.map(safe).join(", ")}`));
      if (!r.restored.length && !r.kept.length) out(c.dim("Nothing to undo. Changes made by commands can't be undone here"));
      return;
    }
    if (cmd === "history") {
      const { sessions } = await call("open", { cwd });
      if (!sessions.length) return out(c.dim("No earlier work in this folder"));
      return sessions.forEach((s, i) => out(`${c.dim(String(i + 1).padStart(2))}  ${safe(s.title)}${s.id === id ? c.dim("  (this one)") : ""}`));
    }
    if (cmd === "open") {
      const s = (await call("open", { cwd })).sessions[Number(rest[0]) - 1];
      return s ? (await show(s.id), review()) : fail("No work with that number. See /history");
    }
    if (cmd === "file") return out(c.dim("Files in this folder don't need attaching. Just name the file"));
    if (commands[cmd]) return commands[cmd](rest);
    // A path such as /etc/hosts is a message, not a command.
    if (cmd.includes("/")) return request(line);
    fail(`Unknown command /${cmd}. Type /help`);
  }

  try {
    let more = [];
    if (pickup) {
      if (!(await pickUp(picking))) return;
    } else if (again) {
      if (place.sessions.length) await show(place.sessions[0].id);
      else out(c.dim("There is no earlier work in this folder, so this starts fresh"));
      if (id && !first) await review();
    } else if (leftover && !first) out(c.dim(`Nobody has checked what a backup did in "${safe(leftover.title)}" yet. Type /review to look at it`));
    while (!input.closed || input.queue.length || first || queued) {
      if (queued) {
        const { text: words = "", carryOn } = queued;
        queued = null;
        if (words) out(`${c.green("›")} ${safe(words)}`);
        await request(words, { carryOn });
        continue;
      }
      let line = first;
      if (first) {
        out(`${c.green("›")} ${safe(first)}`);
        first = "";
      } else {
        if (!more.length) await usageNote();
        line = await input.next(more.length ? c.dim("… ") : `\n${c.green("› ")}`);
      }
      if (line === null) break;
      if (line.endsWith("\\")) {
        more.push(line.slice(0, -1));
        continue;
      }
      const words = [...more, line].join("\n").trim();
      more = [];
      if (!words) continue;
      try {
        if (words.startsWith("/") && !words.includes("\n")) await command(words);
        else await request(words);
      } catch (e) {
        fail(e.message);
      }
    }
  } finally {
    clearTimeout(bell);
    process.removeListener("SIGINT", onInt);
    leave();
  }
  if (id) out(c.dim("Bye. `stayember -c` in this folder carries on from here"));
}
