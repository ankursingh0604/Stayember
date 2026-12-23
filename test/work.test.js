// Working in a folder from the terminal: file tools, asking first, and carrying on with
// another model. Everything happens in throwaway folders with scripted fake models.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createApp } from "../src/server.js";
import { WorkRunner } from "../src/work/runner.js";
import { Engine } from "../src/engine.js";
import { diff, execute, isSecret, locate, plan } from "../src/work/tools.js";
import { fitWork } from "../src/work/fit.js";
import { fromClaudeTool, toWorkPrompt } from "../src/providers/claudecode.js";
import { toChatMessages } from "../src/providers/chatcompletions.js";
import { ProviderError } from "../src/errors.js";
import { connectedStore, fakeProviders, tmpStore } from "./helpers.js";

const BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "bin", "stayember.js");
const isWin = process.platform === "win32";

function folder(files = {}) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "stayember-work-")));
  for (const [name, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
    fs.writeFileSync(path.join(root, name), text);
  }
  return root;
}
const read = (root, f) => fs.readFileSync(path.join(root, f), "utf8");
let n = 0;
const use = (name, args) => ({ tool: { id: `c${++n}`, name, arguments: JSON.stringify(args) } });

// Runs one request with scripted models. `say` answers each question.
async function work(root, script, { say = () => ({ allow: true }), text = "do it", session, store = connectedStore(), auto, onEvent, controller = new AbortController(), now } = {}) {
  const f = fakeProviders(script);
  const engine = new Engine(store, { providers: f.providers, ...(now ? { now } : {}) });
  const runner = new WorkRunner(store, engine, now ? { now } : {});
  session ||= runner.create(root);
  const events = [];
  const emit = (ev) => {
    events.push(ev);
    onEvent?.(ev, controller);
    if (ev.type === "ask") setImmediate(() => runner.answer(ev.id, say(ev)));
  };
  let error = null;
  await runner.run(session, text, { emit, signal: controller.signal, auto }).catch((e) => (error = e));
  return { events, session, runner, calls: f.calls, error, store, asks: events.filter((e) => e.type === "ask") };
}
const results = (s) => s.messages.filter((m) => m.role === "tool").map((m) => m.content);

test("reads, edits and runs a command, asking before the change and the command", async () => {
  const root = folder({ "a.txt": "one\ntwo\nthree\n" });
  const r = await work(root, {
    openai: [use("read_file", { path: "a.txt" }), use("edit_file", { path: "a.txt", old_text: "two", new_text: "2" }), use("run_command", { command: "echo hello" }), { text: "All done." }],
  });
  assert.equal(r.error, null);
  assert.equal(read(root, "a.txt"), "one\n2\nthree\n");
  assert.deepEqual(r.asks.map((a) => a.kind), ["change", "command"]);
  assert.deepEqual(r.asks[0].diff, [[" ", "one"], ["-", "two"], ["+", "2"], [" ", "three"]]);
  const [first, , cmd] = results(r.session);
  assert.equal(first, "one\ntwo\nthree\n");
  assert.match(cmd, /finished\]\nhello/);
  assert.deepEqual(r.events.at(-1).changed, ["a.txt"]);
  assert.equal(r.session.messages.at(-1).content, "All done.");
  assert.deepEqual(r.runner.load(r.session.id).messages, r.session.messages, "saved to disk");
});

test("a no changes nothing and the model hears what the user said", async () => {
  const root = folder({ "a.txt": "x" });
  const r = await work(root, { openai: [use("write_file", { path: "a.txt", content: "y" }), use("run_command", { command: "echo hi > made.txt" }), { text: "Okay." }] }, { say: (q) => ({ allow: false, note: q.kind === "change" ? "use z instead" : "" }) });
  assert.equal(read(root, "a.txt"), "x");
  assert.equal(fs.existsSync(path.join(root, "made.txt")), false);
  assert.match(results(r.session)[0], /said no.*use z instead/);
  assert.match(results(r.session)[1], /said no/);
});

test("yes to all covers changes but never commands, keys or Git's own files", async () => {
  const root = folder({ ".git/config": "[core]" });
  const r = await work(
    root,
    { openai: [use("write_file", { path: "1.txt", content: "1" }), use("write_file", { path: "sub/2.txt", content: "2" }), use("write_file", { path: ".git/hooks/pre-commit", content: "x" }), use("write_file", { path: ".env", content: "x" }), use("run_command", { command: "echo 1" }), use("run_command", { command: "echo 1" }), use("run_command", { command: "echo 2" }), { text: "ok" }] },
    { say: () => ({ allow: true, always: true }) },
  );
  assert.equal(read(root, "sub/2.txt"), "2");
  assert.deepEqual(r.asks.map((a) => a.what), ["1.txt", path.join(".git", "hooks", "pre-commit"), ".env", "echo 1", "echo 2"]);
});

test("changes outside the folder are refused, also through links; reading there asks", async (t) => {
  const outside = folder({ "secret.txt": "top secret" });
  const root = folder({ "in.txt": "x" });
  let linked = true;
  try {
    fs.symlinkSync(outside, path.join(root, "link"), "junction");
  } catch {
    linked = false;
  }
  const far = path.join(outside, "secret.txt");
  const r = await work(root, { openai: [use("write_file", { path: far, content: "gone" }), use("write_file", { path: "../new.txt", content: "x" }), ...(linked ? [use("write_file", { path: "link/new.txt", content: "x" })] : []), use("read_file", { path: far }), { text: "ok" }] }, { say: () => ({ allow: false }) });
  assert.equal(read(outside, "secret.txt"), "top secret");
  assert.deepEqual(fs.readdirSync(outside), ["secret.txt"]);
  assert.equal(r.asks.length, 1, "only the read is asked");
  assert.equal(r.asks[0].kind, "read");
  assert.ok(results(r.session).slice(0, -1).every((x) => /outside the working folder/.test(x)));
  assert.doesNotMatch(JSON.stringify(r.session.messages), /top secret/);
  if (linked) {
    // The folder itself reached by another name, as with /tmp on a Mac.
    const alias = path.join(outside, "alias");
    fs.symlinkSync(root, alias, "junction");
    const at = locate(root, path.join(alias, "in.txt"));
    assert.deepEqual([at.inside, at.shown], [true, "in.txt"]);
    fs.unlinkSync(alias);
  }
  assert.equal(locate(root, "..x/y").inside, true, "a name that starts with dots is not a parent folder");
});

test("files with keys need a yes and never show up in a search", async () => {
  const root = folder({ ".env": "KEY=abc123", "app.js": "const k = 'abc123'" });
  const r = await work(root, { openai: [use("search_files", { pattern: "abc123" }), use("read_file", { path: ".env" }), { text: "ok" }] }, { say: () => ({ allow: false }) });
  assert.equal(results(r.session)[0], "app.js:1: const k = 'abc123'");
  assert.match(r.asks[0].warn, /passwords or keys/);
  assert.doesNotMatch(results(r.session)[1], /abc123/);
  assert.equal(isSecret(".env.example"), false);
  assert.equal(isSecret("server.pem"), true);
});

test("when a model runs out, the next one gets the finished steps and carries on", async () => {
  const root = folder({ "a.txt": "old" });
  const r = await work(root, {
    openai: [use("write_file", { path: "a.txt", content: "new" }), { text: "Now I will", error: "limit" }],
    openrouter: [use("read_file", { path: "a.txt" }), { text: "Finished." }],
  });
  assert.equal(r.error, null);
  assert.deepEqual(r.events.filter((e) => e.type === "using").map((e) => e.continuing), [false, true]);
  assert.ok(r.events.some((e) => e.type === "handoff" && e.limit));
  const seen = r.calls.find((c) => c.provider === "openrouter").messages;
  assert.ok(seen.some((m) => m.tool_calls?.[0].function.name === "write_file"));
  assert.ok(seen.some((m) => m.role === "tool" && /Changed a\.txt/.test(m.content)));
  assert.ok(seen.some((m) => m.content === "Now I will"));
  assert.match(seen.at(-1).content, /cut off there/);
  assert.equal(results(r.session).at(-1), "new");
});

test("when four models in a row run out mid-reply, the fifth still finishes the work", async () => {
  const store = connectedStore();
  store.update((s) => {
    s.accounts.gemini = { key: "g" };
    s.settings.backupCount = 4;
    s.backups = [...["a:free", "b:free", "c:free"].map((model) => ({ provider: "openrouter", model })), { provider: "gemini", model: "gem" }];
  });
  const cut = { text: "Part", error: "limit" };
  const r = await work(folder(), { openai: [cut], openrouter: [cut, cut, cut], gemini: [{ text: "Finished." }] }, { store });
  assert.equal(r.error, null);
  assert.equal(r.events.filter((e) => e.type === "handoff").length, 4);
  assert.equal(r.session.messages.at(-1).content, "Finished.");
});

test("when every model is out, the work waits and then carries on by itself", async () => {
  let at = Date.now();
  const store = connectedStore();
  store.update((s) => delete s.accounts.openrouter);
  const r = await work(folder(), { openai: [{ error: "limit" }, { text: "Back again." }] }, { store, now: () => at, onEvent: (e) => e.type === "waiting" && (at = e.until + 1) });
  assert.equal(r.error, null);
  assert.ok(r.events.some((e) => e.type === "waiting"));
  assert.equal(r.session.messages.at(-1).content, "Back again.");
});

test("a request every model refuses ends with an error instead of waiting forever", async () => {
  const store = connectedStore();
  store.update((s) => delete s.accounts.openrouter);
  const r = await work(folder(), { openai: [{ error: "rejected" }] }, { store });
  assert.equal(r.error?.kind, "out");
  assert.ok(!r.events.some((e) => e.type === "waiting"));
});

test("stopping ends a running command and leaves a history every model accepts", async () => {
  const root = folder();
  const started = Date.now();
  const first = await work(root, { openai: [use("run_command", { command: isWin ? "Start-Sleep 30" : "sleep 30" })] }, { onEvent: (e, c) => e.type === "ask" && setTimeout(() => c.abort(), 700) });
  assert.ok(Date.now() - started < 10_000);
  assert.ok(first.error);
  assert.equal(first.session.messages.at(-1).role, "tool");
  assert.match(first.session.messages.at(-1).content, /[Ss]topped by the user/);
  const second = await work(root, { openai: [{ text: "Fine." }] }, { session: first.session, store: first.store, text: "never mind" });
  const calls = second.calls[0].messages.flatMap((m) => m.tool_calls || []).map((c) => c.id);
  const answered = second.calls[0].messages.filter((m) => m.role === "tool").map((m) => m.tool_call_id);
  assert.deepEqual(answered, calls);
});

test("undo puts files back, and leaves alone what changed since", async () => {
  const root = folder({ "a.txt": "a", "b.txt": "b" });
  const r = await work(root, { openai: [use("write_file", { path: "a.txt", content: "A" }), use("write_file", { path: "b.txt", content: "B" }), use("write_file", { path: "new.txt", content: "N" }), { text: "ok" }] }, { auto: { edits: true } });
  assert.equal(r.asks.length, 0);
  fs.writeFileSync(path.join(root, "b.txt"), "mine");
  assert.deepEqual(r.runner.undoLast(r.session.id), { restored: ["a.txt", "new.txt"], kept: ["b.txt"] });
  assert.equal(read(root, "a.txt"), "a");
  assert.equal(read(root, "b.txt"), "mine");
  assert.equal(fs.existsSync(path.join(root, "new.txt")), false);
});

test("a model stuck on the same step is stopped", async () => {
  const root = folder({ "a.txt": "x" });
  const r = await work(root, { openai: Array.from({ length: 20 }, () => use("read_file", { path: "a.txt" })) });
  assert.equal(r.calls.length, 6);
  assert.match(r.events.find((e) => e.type === "note").text, /kept repeating/);
});

test("mistakes come back to the model as messages, not crashes", async () => {
  const root = folder({ "a.txt": "x x" });
  const r = await work(root, {
    openai: [use("edit_file", { path: "a.txt", old_text: "nope", new_text: "y" }), use("edit_file", { path: "a.txt", old_text: "x", new_text: "y" }), { tool: { id: "bad", name: "write_file", arguments: '{"path": "a.txt", "cont' } }, use("fly", {}), use("read_file", { path: "missing.txt" }), use("read_file", { path: "." }), { text: "ok" }],
  });
  const out = results(r.session);
  [/wasn't found/, /appears 2 times/, /valid JSON/, /no tool called fly/, /no file missing/, /is a folder/].forEach((re, i) => assert.match(out[i], re));
  assert.equal(r.asks.length, 0);
});

test("edits keep Windows line endings and refuse files that aren't UTF-8", () => {
  const root = folder({ "w.txt": "one\r\ntwo\r\nthree\r\n" });
  assert.equal(plan(root, "edit_file", { path: "w.txt", old_text: "one\ntwo", new_text: "1\n2" }).after, "1\r\n2\r\nthree\r\n");
  assert.equal(plan(root, "write_file", { path: "w.txt", content: "a\nb\n" }).after, "a\r\nb\r\n");
  fs.writeFileSync(path.join(root, "old.txt"), Buffer.from([0x63, 0x61, 0x66, 0xe9]));
  assert.throws(() => plan(root, "edit_file", { path: "old.txt", old_text: "caf", new_text: "x" }), /UTF-8/);
});

test("list_files, long files and failing commands", async () => {
  const root = folder({ "a.js": "", "src/b.js": "", "src/c.css": "", "node_modules/x/i.js": "", "long.txt": Array.from({ length: 900 }, (_, i) => `line ${i + 1}`).join("\n") });
  const o = { root, env: process.env };
  assert.equal((await execute("list_files", { pattern: "*.js" }, o)).text, "a.js\nsrc/b.js");
  assert.equal((await execute("list_files", { path: "src" }, o)).text, "src/b.js\nsrc/c.css");
  assert.match((await execute("read_file", { path: "long.txt" }, o)).text, /^\[lines 1 to 500 of 900\]\nline 1\n/);
  assert.match((await execute("read_file", { path: "long.txt", offset: 899 }, o)).text, /line 899\nline 900$/);
  const bad = await execute("run_command", { command: "exit 3" }, o);
  assert.equal(bad.failed, true);
  assert.match(bad.text, /exit code 3/);
  const slow = await execute("run_command", { command: isWin ? "Start-Sleep 20" : "sleep 20", timeout_seconds: 1 }, o);
  assert.match(slow.text, /stopped after 1 seconds/);
});

test("the diff shows only what changed, with gaps marked", () => {
  const a = Array.from({ length: 20 }, (_, i) => `l${i}`);
  const b = [...a];
  b[2] = "X";
  b[17] = "Y";
  const d = diff(a.join("\n"), b.join("\n"));
  assert.deepEqual(d.filter(([s]) => s !== " "), [["-", "l2"], ["+", "X"], ["~", ""], ["-", "l17"], ["+", "Y"]]);
  assert.deepEqual(diff("", "a\nb\n"), [["+", "a"], ["+", "b"]]);
});

test("a long history shrinks for a small model but keeps the latest request", () => {
  const list = [{ role: "system", content: "rules" }, { role: "user", content: "old request" }];
  for (let i = 0; i < 12; i++) {
    list.push({ role: "assistant", content: "", tool_calls: [{ id: `t${i}`, type: "function", function: { name: "read_file", arguments: "{}" } }] }, { role: "tool", tool_call_id: `t${i}`, content: "word ".repeat(2000) });
    if (i === 3) list.push({ role: "user", content: "THE REQUEST" });
  }
  const cap = { tokens: 5000, chars: 17_000 };
  const out = fitWork(list, cap);
  assert.ok(out.reduce((s, m) => s + (m.content?.length || 0), 0) < cap.chars);
  assert.equal(out[0].content, "rules");
  assert.ok(out.some((m) => m.content === "THE REQUEST"));
  const ids = new Set(out.flatMap((m) => m.tool_calls || []).map((c) => c.id));
  assert.ok(out.filter((m) => m.role === "tool").every((m) => ids.has(m.tool_call_id)));
  assert.equal(fitWork(list, { tokens: 1e6 }), list);
});

test("Gemini gets its signatures back, and other services never see them", () => {
  const sig = { google: { thought_signature: "S" } };
  const call = (id, extra) => ({ id, type: "function", function: { name: "f", arguments: "{}" }, ...(extra ? { extra_content: extra } : {}) });
  const m = [{ role: "assistant", content: "", tool_calls: [call("1", sig), call("2")] }, { role: "assistant", content: "", tool_calls: [call("3"), call("4")] }];
  const g = toChatMessages(m, { signed: true });
  assert.deepEqual(g[0].tool_calls.map((t) => t.extra_content), [sig, undefined]);
  assert.equal(g[1].tool_calls[0].extra_content.google.thought_signature, "skip_thought_signature_validator");
  assert.ok(toChatMessages(m)[0].tool_calls.every((t) => !("extra_content" in t)));
});

test("Claude Code's steps are asked about, kept, and handed to the next model", async () => {
  const root = folder({ "a.txt": "old" });
  const store = connectedStore();
  store.update((s) => {
    s.accounts["claude-code"] = { version: "2.1.355" };
    s.primary = { provider: "claude-code", model: "" };
  });
  const f = fakeProviders({ openrouter: [{ text: "I finished it." }] });
  let runner;
  let secret;
  f.providers["claude-code"] = {
    ownTools: true,
    supportsTools: false,
    async *stream(_a, req) {
      secret = req.work.hook.secret;
      yield { type: "meta", session: "s-1" };
      yield { type: "text", text: "Editing." };
      yield { type: "history", message: { role: "assistant", content: "Editing." } };
      const input = { file_path: path.join(root, "a.txt"), old_string: "old", new_string: "new" };
      const g = await runner.fromHook({ secret, tool: "Edit", input });
      assert.equal(g.allow, true);
      fs.writeFileSync(path.join(root, "a.txt"), "new");
      const same = fromClaudeTool("Edit", input);
      yield { type: "history", message: { role: "assistant", content: "", tool_calls: [{ id: "x", type: "function", function: { name: same.name, arguments: JSON.stringify(same.args) } }] } };
      yield { type: "history", message: { role: "tool", tool_call_id: "x", content: "updated" } };
      assert.match((await runner.fromHook({ secret, tool: "Write", input: { file_path: path.join(root, "..", "z"), content: "" } })).reason, /outside/);
      assert.equal((await runner.fromHook({ secret, tool: "mcp__mail__send", input: { to: "x" } })).allow, false);
      assert.equal((await runner.fromHook({ secret: "wrong", tool: "Read", input: {} })).allow, false);
      throw new ProviderError("limit", "Your Claude plan limit is reached.", { provider: "claude-code" });
    },
  };
  runner = new WorkRunner(store, new Engine(store, { providers: f.providers }));
  const session = runner.create(root);
  const events = [];
  await runner.run(session, "change old to new", {
    signal: new AbortController().signal,
    emit: (ev) => {
      events.push(ev);
      if (ev.type === "ask") setImmediate(() => runner.answer(ev.id, { allow: ev.kind === "change" }));
    },
  });
  assert.deepEqual(events.filter((e) => e.type === "ask").map((e) => e.kind), ["change", "tool"]);
  const seen = f.calls[0].messages;
  assert.deepEqual(seen.slice(1).map((m) => m.role), ["user", "assistant", "tool"]);
  assert.equal(seen[2].tool_calls[0].function.name, "edit_file");
  assert.equal(session.claude.id, "s-1");
  assert.deepEqual(session.messages.slice(session.claude.at).map((m) => m.content), ["I finished it."], "Claude is told only this when it is back");
  assert.deepEqual(events.at(-1).changed, ["a.txt"]);
  assert.equal((await runner.fromHook({ secret, tool: "Read", input: {} })).allow, false, "the secret ends with the work");
  const p = toWorkPrompt([...session.messages.slice(session.claude.at), { role: "user", content: "next" }], true);
  assert.match(p, /another assistant carried on[^]*I finished it\.[^]*<\/work_so_far>\n\nnext$/);
});

// ------------------------------------------------------------------ the terminal command
async function start(script, { store = connectedStore() } = {}) {
  const f = fakeProviders(script);
  const app = createApp({ store, providers: f.providers, port: 0 });
  const port = await app.listen(0);
  const run = (cwd, args, input = "") =>
    new Promise((resolve) => {
      const child = spawn(process.execPath, [BIN, ...args], { cwd, env: { ...process.env, STAYEMBER_PORT: String(port), STAYEMBER_NO_SPAWN: "1", NO_COLOR: "1", STAYEMBER_DATA_DIR: store.dir } });
      let out = "";
      child.stdout.on("data", (d) => (out += d));
      child.stderr.on("data", (d) => (out += d));
      child.stdin.end(input);
      child.on("close", (code) => resolve({ code, out }));
    });
  return { app, port, store, run, calls: f.calls };
}

test("Stayember closing while it asks a question says so instead of waiting for an answer", async (t) => {
  const root = folder({ "a.txt": "one\n" });
  const s = await start({ openai: [use("write_file", { path: "a.txt", content: "two\n" })] });
  const child = spawn(process.execPath, [BIN], { cwd: root, env: { ...process.env, STAYEMBER_PORT: String(s.port), STAYEMBER_NO_SPAWN: "1", NO_COLOR: "1", STAYEMBER_DATA_DIR: s.store.dir } });
  t.after(() => child.kill());
  let out = "";
  const until = async (re) => {
    for (let i = 0; i < 200 && !re.test(out); i++) await new Promise((r) => setTimeout(r, 50));
    assert.match(out, re);
  };
  child.stdout.on("data", (d) => (out += d));
  child.stderr.on("data", (d) => (out += d));
  await until(/Work here\?/);
  child.stdin.write("y\n");
  await until(/Say what you want done/);
  child.stdin.write("change one to two\n");
  await until(/Make this change\?/);
  s.app.close();
  s.app.server.closeAllConnections(); // as when the program ends
  await until(/Stayember closed before the work was finished/);
  assert.equal(read(root, "a.txt"), "one\n");
});

test("stayember in a folder: trust question, change, command, undo, and -c later", async (t) => {
  const root = folder({ "a.txt": "one\n" });
  const s = await start({ openai: [use("write_file", { path: "a.txt", content: "two\n" }), use("run_command", { command: "echo ran\u202e it" }), { text: "Changed it." }, { text: "Hello again." }] });
  t.after(() => s.app.close());
  const r = await s.run(root, [], "y\nchange one to two\ny\nn\n/undo\n/history\n");
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /Work here\?/);
  assert.match(r.out, /● Change a\.txt\n {2}- one\n {2}\+ two\n/);
  assert.match(r.out, /\$ echo ran� it/, "hidden characters are shown");
  assert.match(r.out, /Changed it\./);
  assert.match(r.out, /✓ Changed a\.txt/);
  assert.match(r.out, /✓ Put back a\.txt/);
  assert.match(r.out, / 1 {2}change one to two/);
  assert.equal(read(root, "a.txt"), "one\n");
  const again = await s.run(root, ["-c", "hi"]);
  assert.doesNotMatch(again.out, /Work here/);
  assert.match(again.out, /Carrying on with "change one to two"/);
  assert.match(again.out, /Hello again\./);
  assert.ok(s.calls.at(-1).messages.some((m) => m.content === "change one to two"));
});

test("without a yes nothing starts, and nobody else can start work", async (t) => {
  const root = folder();
  const s = await start({ openai: [use("write_file", { path: "x.txt", content: "x" }), { text: "ok" }] });
  t.after(() => s.app.close());
  await s.run(root, ["make x"], "");
  assert.equal(s.calls.length, 0);
  const r = await s.run(root, ["make x please"], "y\n");
  assert.equal(fs.existsSync(path.join(root, "x.txt")), false, "no answer counts as no");
  assert.match(r.out, /Create x\.txt/);
  for (const what of ["run", "open", "answer", "undo", "session"]) {
    const res = await fetch(`http://127.0.0.1:${s.port}/api/work/${what}`, { method: "POST", headers: { "Content-Type": "application/json", "X-Stayember-Work": "guess" }, body: JSON.stringify({ cwd: root, text: "x" }) });
    assert.equal(res.status, 403, what);
  }
  const none = await start({}, { store: tmpStore() });
  t.after(() => none.app.close());
  const m = await none.run(root, ["hello there"], "y\n");
  assert.equal(m.code, 1);
  assert.match(m.out, /stayember connect chatgpt/);
});
