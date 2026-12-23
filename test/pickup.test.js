// Carrying on a Claude Code session that stopped, and having the main model check what a
// backup did. The sessions are written here the way Claude Code 2.1.357 writes them, in
// throwaway folders; Claude Code itself is never started.
import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { createApp } from "../src/server.js";
import { CARRY_ON, WorkRunner } from "../src/work/runner.js";
import { Engine } from "../src/engine.js";
import { findSessions, foldersWithSessions, isOpen, readSession } from "../src/work/claude-sessions.js";
import { fitWork } from "../src/work/fit.js";
import * as cc from "../src/providers/claudecode.js";
import { ProviderError } from "../src/errors.js";
import { connectedStore, fakeProviders, tmpDir } from "./helpers.js";

const BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "bin", "stayember.js");
const LIMIT = "You've hit your 5-hour limit · resets 11:07am";

function folder(files = {}) {
  const root = fs.realpathSync.native(tmpDir("stayember-pickup-"));
  for (const [name, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
    fs.writeFileSync(path.join(root, name), text);
  }
  return root;
}
const read = (root, f) => fs.readFileSync(path.join(root, f), "utf8");
const sum = (file) => crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
let n = 0;
const use = (name, args) => ({ tool: { id: `c${++n}`, name, arguments: JSON.stringify(args) } });

// Writes a session. Each step follows the one before it, unless it names another parent.
class Session {
  constructor(root, { config = tmpDir("stayember-claude-"), dir = root } = {}) {
    Object.assign(this, { root, config, env: { CLAUDE_CONFIG_DIR: config }, id: crypto.randomUUID(), rows: [], last: null, calls: 0 });
    this.file = path.join(config, "projects", dir.replace(/[^a-zA-Z0-9]/g, "-"), `${this.id}.jsonl`);
  }
  add(type, extra, { parent = this.last } = {}) {
    const row = { parentUuid: parent, isSidechain: false, type, uuid: crypto.randomUUID(), cwd: this.root, sessionId: this.id, ...extra };
    this.rows.push(row);
    this.last = row.uuid;
    return row.uuid;
  }
  user(content, extra, at) {
    return this.add("user", { message: { role: "user", content }, ...extra }, at);
  }
  // Claude Code writes every part of one message as a row of its own.
  claude(...blocks) {
    const id = `msg_${crypto.randomUUID()}`;
    for (const b of blocks) this.add("assistant", { message: { id, role: "assistant", content: [typeof b === "string" ? { type: "text", text: b } : b] } });
    return this;
  }
  tool(name, input, result, { failed = false } = {}) {
    const id = `toolu_${++this.calls}`;
    this.claude({ type: "tool_use", id, name, input });
    if (result !== undefined) this.user([{ type: "tool_result", tool_use_id: id, content: result, ...(failed ? { is_error: true } : {}) }]);
    return this;
  }
  limit(text = LIMIT, error = "rate_limit") {
    this.add("assistant", { isApiErrorMessage: true, error, quotaLimits: { resetsAt: 1_900_000_000 }, message: { id: crypto.randomUUID(), role: "assistant", content: [{ type: "text", text }] } });
    return this;
  }
  save(at) {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    fs.writeFileSync(this.file, `${JSON.stringify({ type: "mode", mode: "default" })}\n${this.rows.map((r) => JSON.stringify(r)).join("\n")}\n`);
    if (at) fs.utimesSync(this.file, at / 1000, at / 1000);
    return this;
  }
}
const stuck = (root, opts) => {
  const s = new Session(root, opts);
  s.user("Change the port to 8080 and the name to demo2");
  s.claude("Reading the config.").tool("Read", { file_path: path.join(root, "app.conf") }, "1\tport = 80\n2\tname = demo\n3\t");
  s.tool("Edit", { file_path: path.join(root, "app.conf"), old_string: "port = 80", new_string: "port = 8080" }, "The file has been updated. You don't need to read it again.");
  return s.limit();
};

// ------------------------------------------------------------------ reading a session
test("a stopped session becomes a history other models can carry on", async () => {
  const root = folder();
  const s = stuck(root).save();
  const r = await readSession(s.file);
  assert.equal(r.asked, "Change the port to 8080 and the name to demo2");
  assert.equal(r.said, "Reading the config.");
  assert.deepEqual(r.stopped, { kind: "limit", text: LIMIT, resetsAt: 1_900_000_000_000 });
  assert.deepEqual(r.changed, [path.join(root, "app.conf")]);
  assert.deepEqual(r.messages.map((m) => m.role), ["user", "assistant", "assistant", "tool", "assistant", "tool"]);
  assert.equal(r.messages[3].content, "port = 80\nname = demo", "without Claude Code's line numbers");
  assert.equal(r.messages[5].content, "Changed.");
  const edit = r.messages[4].tool_calls[0].function;
  assert.equal(edit.name, "edit_file");
  assert.deepEqual(JSON.parse(edit.arguments), { path: path.join(root, "app.conf"), old_text: "port = 80", new_text: "port = 8080" });
});

test("steps Claude did at once stay together, each with its result", async () => {
  const s = new Session(folder());
  s.user("look around");
  s.claude("Looking.", { type: "tool_use", id: "a", name: "Bash", input: { command: "ls" } }, { type: "tool_use", id: "b", name: "Bash", input: { command: "pwd" } });
  const [, , first, second] = s.rows;
  // Each result hangs on its own call, so only one of them leads to what came after.
  s.user([{ type: "tool_result", tool_use_id: "a", content: "x.txt" }], {}, { parent: first.uuid });
  s.user([{ type: "tool_result", tool_use_id: "b", content: "/tmp" }], {}, { parent: second.uuid });
  s.claude("One file.").save();
  const r = await readSession(s.file);
  assert.deepEqual(r.messages.map((m) => m.content), ["look around", "Looking.", "x.txt", "/tmp", "One file."]);
  assert.deepEqual(r.messages[1].tool_calls.map((c) => c.id), ["a", "b"]);
  assert.equal(r.stopped.kind, null, "Claude had finished");
});

test("a step cut off half way says so, and an error isn't called a limit", async () => {
  const s = new Session(folder());
  s.user("run the tests");
  s.tool("Bash", { command: "npm test" }).save();
  let r = await readSession(s.file);
  assert.equal(r.stopped.kind, "cut");
  assert.match(r.messages.at(-1).content, /cut off before it finished/);
  s.limit("API Error: 500", "server_error").save();
  r = await readSession(s.file);
  assert.equal(r.stopped.kind, "error");
});

test("what was asked is the real request, not the continues typed after the limit", async () => {
  const s = stuck(folder());
  for (const t of ["continue", "Go on!", "please continue"]) (s.user(t), s.limit());
  const r = await readSession(s.save().file);
  assert.equal(r.asked, "Change the port to 8080 and the name to demo2");
  assert.deepEqual(r.messages.filter((m) => m.role === "user").map((m) => !!m.note), [false, true, true, true], "so a small model keeps the real one");
  const mark = r.mark;
  s.user("continue");
  s.limit();
  assert.equal((await readSession(s.save().file)).mark, mark, "nothing new happened");
  s.claude("Now the name.");
  assert.notEqual((await readSession(s.save().file)).mark, mark);
});

test("going back in Claude Code drops the branch that was left, and a summary replaces old talk", async () => {
  const s = new Session(folder());
  const start = s.user("first idea");
  s.claude("Did the first idea.");
  s.user("second idea", {}, { parent: start });
  s.claude("Did the second idea.").save();
  let r = await readSession(s.file);
  assert.deepEqual(r.messages.map((m) => m.content), ["first idea", "second idea", "Did the second idea."]);
  s.add("system", { subtype: "compact_boundary", content: "Conversation compacted" }, { parent: null });
  s.user("The user wanted two ideas.\nIf you need specific details from before compaction, read x.jsonl", { isCompactSummary: true });
  s.user("third idea");
  s.limit().save();
  r = await readSession(s.file);
  assert.deepEqual(r.messages.map((m) => m.content.trim()), ["[Summary by Claude Code of the work before this point]\nThe user wanted two ideas.", "third idea"]);
  assert.equal(r.asked, "third idea");
});

test("keys, secret files, reminders and pictures are left out", async () => {
  const root = folder();
  const key = `ghp_${"a1B2".repeat(9)}`;
  const s = new Session(root);
  s.user([{ type: "text", text: `Use ${key} for this<system-reminder>be nice</system-reminder>` }, { type: "image", source: { type: "base64", data: "AAAA" } }]);
  s.tool("Read", { file_path: path.join(root, ".env") }, "1\tPASSWORD=hunter2");
  s.tool("Write", { file_path: path.join(root, ".env"), content: "PASSWORD=hunter3" }, "ok");
  s.tool("Bash", { command: "printenv" }, `TOKEN=${key}\n<system-reminder>secret plan</system-reminder>`);
  const r = await readSession(s.limit().save().file);
  const all = JSON.stringify(r.messages);
  for (const gone of [key, "hunter2", "hunter3", "be nice", "secret plan", "AAAA"]) assert.ok(!all.includes(gone), gone);
  assert.match(r.messages[0].content, /A picture was here/);
  assert.equal(r.left.pictures, 1);
  assert.ok(r.left.keys >= 3);
});

test("commands, queued messages, helpers and lists of steps are understood", async () => {
  const s = new Session(folder());
  const c = s.user("<command-message>fix</command-message>\n<command-name>/fix</command-name>\n<command-args>login</command-args>");
  s.user([{ type: "text", text: "Fix the bug in: login" }], { isMeta: true }, { parent: c });
  s.tool("TodoWrite", { todos: [{ content: "find it", status: "completed" }, { content: "fix it", status: "pending" }] }, "ok");
  s.add("attachment", { attachment: { type: "queued_command", prompt: "also check logout" } });
  s.tool("mcp__tracker__read", { id: 7 }, "Bug 7: login fails");
  s.user("<command-name>/usage</command-name>");
  s.user("<local-command-stdout>50% used</local-command-stdout>");
  s.add("user", { isSidechain: true, message: { role: "user", content: "a helper's own talk" } }, { parent: null });
  s.last = s.rows.at(-2).uuid;
  const r = await readSession(s.limit().save().file);
  const all = r.messages.map((m) => m.content).join("\n");
  assert.equal(r.messages[0].content, "/fix login\n\nFix the bug in: login");
  assert.equal(r.asked, "also check logout");
  assert.match(all, /mcp__tracker__read[^]*Bug 7: login fails/);
  assert.match(all, /list of steps[^]*fix it/);
  assert.doesNotMatch(all, /50% used|helper's own talk/);
});

test("odd files: broken lines, rare line separators and nothing to read", async () => {
  const s = new Session(folder());
  s.user("keep\u2028this\u2029whole");
  s.claude("Yes.").save();
  fs.appendFileSync(s.file, '{"type":"assistant","uuid":"half');
  assert.equal((await readSession(s.file)).asked, "keep\u2028this\u2029whole");
  fs.writeFileSync(s.file, '{"type":"mode"}\nnonsense\n');
  await assert.rejects(readSession(s.file), /no conversation/);
});

test("sessions are found by the folder inside them, newest first", () => {
  const base = folder({ "a-b/x": "", "a.b/x": "" });
  const [one, two] = ["a-b", "a.b"].map((d) => path.join(base, d)); // both get the same folder name
  const config = tmpDir("stayember-claude-");
  const old = stuck(one, { config }).save(Date.now() - 60_000);
  const recent = stuck(one, { config }).save();
  const other = stuck(two, { config }).save();
  const { env } = old;
  assert.deepEqual(findSessions(one, { env }).map((s) => s.id), [recent.id, old.id]);
  assert.deepEqual(findSessions(two, { env }).map((s) => s.id), [other.id]);
  assert.deepEqual(foldersWithSessions(folder(), { env }).length, 1, "one per place where Claude Code keeps them");
  assert.deepEqual(findSessions(base, { env }), []);
  assert.deepEqual(findSessions(base, { env: { CLAUDE_CONFIG_DIR: path.join(base, "none") } }), []);
});

test("a session started under another name for the folder is found too", () => {
  const base = folder({ "shop/x": "", "other/x": "" });
  const shop = path.join(base, "shop");
  const link = path.join(base, "SHOPFO~1"); // stands in for a short Windows path
  fs.symlinkSync(shop, link, "junction");
  const config = tmpDir("stayember-claude-");
  const s = stuck(link, { config }).save();
  stuck(path.join(base, "other"), { config }).save();
  assert.deepEqual(findSessions(shop, { env: s.env }).map((x) => x.id), [s.id]);
  assert.deepEqual(foldersWithSessions(shop, { env: s.env }).map((x) => path.basename(x.path)), ["other"]);
});

test("an open Claude Code window is noticed, one that ended isn't", () => {
  const s = stuck(folder());
  const note = (pid) => {
    fs.mkdirSync(path.join(s.config, "sessions"), { recursive: true });
    fs.writeFileSync(path.join(s.config, "sessions", `${pid}.json`), JSON.stringify({ pid, sessionId: s.id }));
  };
  assert.equal(isOpen(s.id, s.env), false);
  note(2 ** 22 + 12345); // more than any process here
  assert.equal(isOpen(s.id, s.env), false);
  note(process.pid);
  assert.equal(isOpen(s.id, s.env), true);
  assert.equal(isOpen(crypto.randomUUID(), s.env), false);
});

// ------------------------------------------------------------------ carrying it on
// Claude is the main model here. `claude` and `backup` are what each does, one step per turn.
function lab({ claude = [], backup = [], main = "claude-code" } = {}) {
  const store = connectedStore();
  store.update((s) => {
    s.accounts["claude-code"] = { version: "2.1.357" };
    s.primary = { provider: main, model: "" };
    s.backups = [{ provider: "openai", model: "gpt-x", name: "GPT X" }];
  });
  const f = fakeProviders({ openai: backup });
  let time = Date.now();
  const asked = [];
  let runner;
  f.providers["claude-code"] = {
    ownTools: true,
    supportsTools: false,
    async *stream(_a, req) {
      asked.push(req.work);
      const step = claude.shift() || "limit";
      if (step === "limit") throw new ProviderError("limit", "Your Claude plan limit is reached.", { provider: "claude-code", resetsAt: time + 3600_000 });
      yield { type: "meta", session: step.id };
      if (step.edit) {
        const [name, before, after] = step.edit;
        const input = { file_path: path.join(req.work.cwd, name), old_string: before, new_string: after };
        const g = await runner.fromHook({ secret: req.work.hook.secret, tool: "Edit", input });
        const same = cc.fromClaudeTool("Edit", input);
        if (g.allow) fs.writeFileSync(input.file_path, fs.readFileSync(input.file_path, "utf8").replace(before, after));
        yield { type: "history", message: { role: "assistant", content: "", tool_calls: [{ id: `t${++n}`, type: "function", function: { name: same.name, arguments: JSON.stringify(same.args) } }] } };
        yield { type: "history", message: { role: "tool", tool_call_id: `t${n}`, content: g.allow ? "updated" : g.reason } };
      }
      if (step.stop) step.stop.abort();
      if (step.stop || step.limit) throw new ProviderError("limit", "Your Claude plan limit is reached.", { provider: "claude-code", resetsAt: time + 3600_000 });
      yield { type: "text", text: step.text };
      yield { type: "history", message: { role: "assistant", content: step.text } };
      yield { type: "finish", reason: "stop" };
    },
    listModels: async () => [],
  };
  const now = () => time;
  runner = new WorkRunner(store, new Engine(store, { providers: f.providers, now }), { now });
  const events = [];
  const opts = (signal = new AbortController().signal, say = () => ({ allow: true })) => ({
    signal,
    emit: (ev) => {
      events.push(ev);
      if (ev.type === "ask") setImmediate(() => runner.answer(ev.id, say(ev)));
    },
  });
  return { store, runner, events, opts, asked, calls: f.calls, later: (ms) => (time += ms), copies: () => fs.readdirSync(path.join(store.dir, "work", "away"), { recursive: true }).filter((x) => /[0-9a-f-]{36}[\\/]/.test(x)) };
}

test("picking up: Claude first in a copy of its session, then the backup with everything", async () => {
  const root = folder({ "app.conf": "port = 8080\nname = demo\n" });
  const s = stuck(root).save();
  const before = sum(s.file);
  const l = lab({ backup: [use("edit_file", { path: "app.conf", old_text: "demo", new_text: "dmeo2" }), use("run_command", { command: "echo ok" }), { text: "Changed the name." }] });
  const { session } = await l.runner.pickUp(root, s.id, { env: s.env });
  assert.equal(session.title, "Change the port to 8080 and the name to demo2");
  await l.runner.run(session, "", { ...l.opts(), carryOn: true });
  assert.deepEqual({ id: l.asked[0].claude.id, fork: l.asked[0].claude.fork }, { id: s.id, fork: true });
  assert.deepEqual(l.asked[0].unseen.map((m) => m.content), [CARRY_ON]);
  const got = l.calls[0].messages;
  assert.equal(got[1].content, "Change the port to 8080 and the name to demo2");
  assert.equal(got.at(-1).content, CARRY_ON);
  assert.equal(read(root, "app.conf"), "port = 8080\nname = dmeo2\n");
  assert.equal(sum(s.file), before, "the user's own session is untouched");

  // What is there to check, first while Claude is out and then when it is back.
  let work = await l.runner.unchecked(session);
  assert.equal(work.ready, false);
  assert.ok(work.until > Date.now());
  assert.deepEqual(work.files.map((f) => [f.shown, f.added, f.removed, f.isNew, f.changedSince]), [["app.conf", 1, 1, false, false]]);
  assert.deepEqual(work.commands, ["echo ok"]);
  l.later(2 * 3600_000);
  work = await l.runner.unchecked(session);
  assert.equal(work.ready, true);
  assert.ok(l.runner.open(root).sessions[0].unchecked);
  assert.equal(l.copies().length, 1);

  l.events.length = 0;
  const claude = l.runner.engine.providers["claude-code"];
  const real = claude.stream;
  let request;
  claude.stream = async function* (a, req) {
    request = req;
    yield { type: "meta", session: "11111111-1111-4111-8111-111111111111" };
    const g = await l.runner.fromHook({ secret: req.work.hook.secret, tool: "Edit", input: { file_path: path.join(root, "app.conf"), old_string: "dmeo2", new_string: "demo2" } });
    if (g.allow) fs.writeFileSync(path.join(root, "app.conf"), "port = 8080\nname = demo2\n");
    yield { type: "history", message: { role: "assistant", content: "Fixed a typo." } };
    yield { type: "finish", reason: "stop" };
  };
  await l.runner.check(session, l.opts());
  claude.stream = real;
  const last = request.messages.at(-1).content;
  assert.match(last, /GPT X[^]*app\.conf \(changed\)[^]*- name = demo\n\+ name = dmeo2[^]*echo ok/);
  assert.match(cc.toWorkPrompt(request.work.unseen, true), /Changed the name\.[^]*<\/work_so_far>\n\nCheck the work done/);
  assert.equal(l.events.filter((e) => e.type === "ask").length, 1, "Claude asks before its fix too");
  assert.equal(read(root, "app.conf"), "port = 8080\nname = demo2\n");
  assert.equal(await l.runner.unchecked(session), null);
  assert.equal(l.copies().length, 0, "the copies are gone once it is checked");
  assert.equal(session.title, "Change the port to 8080 and the name to demo2");
  assert.equal(sum(s.file), before);

  // Stayember's own Claude sessions aren't offered, and the one taken over is marked.
  const mine = stuck(root, { config: s.config });
  mine.id = "11111111-1111-4111-8111-111111111111";
  mine.file = path.join(path.dirname(s.file), `${mine.id}.jsonl`);
  mine.save();
  let found = await l.runner.claudeSessions(root, { env: s.env, max: 8 });
  assert.deepEqual(found.sessions.map((x) => [x.id, x.already?.id]), [[s.id, session.id]]);
  // Until the user goes on with it in Claude Code.
  mine.save(Date.now() + 5 * 3600_000);
  found = await l.runner.claudeSessions(root, { env: s.env, max: 8 });
  assert.deepEqual(found.sessions.map((x) => x.id), [mine.id, s.id]);
});

test("a check Claude can't finish leaves the work unchecked, and no backup takes it over", async () => {
  const root = folder({ "a.txt": "one\n" });
  const l = lab({ claude: ["limit", { id: "s-1", limit: true }], backup: [use("write_file", { path: "a.txt", content: "two\n" }), { text: "Done." }, { text: "Hello." }] });
  const session = l.runner.create(root);
  await l.runner.run(session, "change one to two", l.opts());
  l.later(2 * 3600_000);
  const before = l.calls.length;
  await assert.rejects(l.runner.check(session, l.opts()), /can't check it yet[^]*stays marked as unchecked/);
  assert.equal(l.calls.length, before, "the backup wasn't asked");
  const work = await l.runner.unchecked(session);
  assert.equal(work.files.length, 1);
  assert.equal(work.ready, false);
  await l.runner.run(session, "say hello", l.opts());
  const got = l.calls.at(-1).messages;
  assert.match(got.at(-2).content, /that check was stopped/);
  assert.equal(got.at(-1).content, "say hello");
});

test("putting a backup's work back spares what the user changed", async () => {
  const root = folder({ "a.txt": "one\n", "b.txt": "one\n", "c.txt": "one\n" });
  const write = (p) => use("write_file", { path: p, content: "backup\n" });
  const l = lab({ backup: [write("a.txt"), write("b.txt"), write("c.txt"), write("new.txt"), { text: "Done." }, use("edit_file", { path: "a.txt", old_text: "backup", new_text: "backup again" }), { text: "Done." }] });
  const session = l.runner.create(root);
  await l.runner.run(session, "do it", l.opts());
  fs.writeFileSync(path.join(root, "b.txt"), "mine\n"); // and then the backup works some more
  await l.runner.run(session, "once more", l.opts());
  fs.writeFileSync(path.join(root, "c.txt"), "mine\n"); // nothing happens after this
  const { files } = await l.runner.unchecked(session);
  assert.deepEqual(files.map((f) => [f.shown, f.isNew, f.changedSince]), [["a.txt", false, false], ["b.txt", false, true], ["c.txt", false, true], ["new.txt", true, false]]);
  const r = l.runner.settle(session.id, true);
  assert.deepEqual(r, { restored: ["a.txt", "new.txt"], kept: ["b.txt", "c.txt"] });
  assert.deepEqual(["a.txt", "b.txt", "c.txt"].map((f) => read(root, f)), ["one\n", "mine\n", "mine\n"]);
  assert.equal(fs.existsSync(path.join(root, "new.txt")), false);
  assert.match(l.runner.load(session.id).messages.at(-1).content, /put these files back/);
  assert.equal(await l.runner.unchecked(l.runner.load(session.id)), null);
});

test("only a backup's changes wait for a check", async () => {
  const root = folder({ "a.txt": "one\n", ".env": "KEY=old\n" });
  const own = lab({ claude: [{ id: "s-1", edit: ["a.txt", "one", "two"], text: "Done." }] });
  const s1 = own.runner.create(root);
  await own.runner.run(s1, "do it", own.opts());
  assert.equal(await own.runner.unchecked(s1), null, "the main model's own work");
  assert.equal(s1.away, undefined);

  const looks = lab({ backup: [use("read_file", { path: "a.txt" }), use("run_command", { command: "git status" }), { text: "All fine." }] });
  const s2 = looks.runner.create(root);
  await looks.runner.run(s2, "look", looks.opts());
  assert.equal(await looks.runner.unchecked(s2), null, "it only looked");

  const undone = lab({ backup: [use("write_file", { path: "a.txt", content: "x" }), use("write_file", { path: ".env", content: "KEY=new\n" }), { text: "Done." }] });
  const s3 = undone.runner.create(root);
  await undone.runner.run(s3, "do it", undone.opts());
  const { files } = await undone.runner.unchecked(s3);
  assert.doesNotMatch(JSON.stringify(files), /KEY=/, "keys aren't shown or sent for a check");
  undone.store.update((s) => (s.primary = { provider: "openai", model: "gpt-x" }));
  assert.equal(await undone.runner.unchecked(s3), null, "a model isn't asked to check itself");
  undone.store.update((s) => (s.primary = { provider: "claude-code", model: "" }));
  assert.ok(await undone.runner.unchecked(s3));
  undone.runner.undoLast(s3.id);
  assert.equal(await undone.runner.unchecked(undone.runner.load(s3.id)), null, "/undo leaves nothing to check");
  assert.equal(undone.copies().length, 0);
});

test("stopping a check keeps the work unchecked", async () => {
  const root = folder({ "a.txt": "one\n" });
  const stop = new AbortController();
  const l = lab({ claude: ["limit", { id: "s-1", stop }], backup: [use("write_file", { path: "a.txt", content: "two\n" }), { text: "Done." }] });
  const session = l.runner.create(root);
  await l.runner.run(session, "do it", l.opts());
  l.later(2 * 3600_000);
  await assert.rejects(l.runner.check(session, l.opts(stop.signal)));
  assert.equal((await l.runner.unchecked(session)).files.length, 1);
});

test("a very long session still fits a small model quickly", async () => {
  const s = new Session(folder());
  s.user("THE ASK");
  for (let i = 0; i < 1000; i++) s.tool("Bash", { command: `echo ${i}` }, "word ".repeat(800));
  for (const t of ["continue", "continue"]) (s.user(t), s.limit());
  const r = await readSession(s.save().file);
  const started = Date.now();
  const out = fitWork([{ role: "system", content: "rules" }, ...r.messages, { role: "user", note: true, content: CARRY_ON }], { tokens: 8000 });
  assert.ok(Date.now() - started < 5000);
  assert.ok(out.some((m) => m.content === "THE ASK"));
  assert.equal(out.at(-1).content, CARRY_ON);
});

// ------------------------------------------------------------------ starting Claude Code
test("Claude Code gets a copy of a picked up session, and falls back when one is gone", async () => {
  const dir = tmpDir();
  const spawnWith = (gone, seen) => (_bin, args) => {
    const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), kill() {} });
    let input = "";
    child.stdin.on("data", (d) => (input += d)).on("end", () => {
      const id = args.includes("--resume") ? args[args.indexOf("--resume") + 1] : null;
      seen.push({ id, fork: args.includes("--fork-session"), input });
      const lost = gone.includes(id);
      if (lost) child.stderr.write(`No conversation found with session ID: ${id}`);
      else child.stdout.write([{ type: "system", subtype: "init", session_id: "new" }, { type: "result", subtype: "success", is_error: false }].map((x) => `${JSON.stringify(x)}\n`).join(""));
      child.stdout.end();
      child.stderr.end();
      setImmediate(() => child.emit("close", lost ? 1 : 0));
    });
    return child;
  };
  const messages = ["asked in Claude Code", "done by a backup", "the next request"].map((content, i) => ({ role: i === 1 ? "assistant" : "user", content }));
  const run = async (claude, gone = []) => {
    const seen = [];
    const work = { cwd: dir, claude, unseen: messages.slice(claude.at), sinceOrigin: claude.origin ? messages.slice(claude.origin.at) : null, hook: { url: "http://x", secret: "s" } };
    for await (const _ of cc.stream({ workdir: dir, version: "2.1.357" }, { messages, work }, { spawnImpl: spawnWith(gone, seen) }));
    return seen;
  };
  assert.deepEqual((await run({ id: "theirs", at: 1, fork: true })).map(({ id, fork }) => [id, fork]), [["theirs", true]]);
  const both = await run({ id: "copy", at: 2, origin: { id: "theirs", at: 1 } }, ["copy"]);
  assert.deepEqual(both.map(({ id, fork }) => [id, fork]), [["copy", false], ["theirs", true]]);
  assert.equal(both[0].input, "the next request");
  assert.match(both[1].input, /done by a backup/);
  const none = await run({ id: "copy", at: 2, origin: { id: "theirs", at: 1 } }, ["copy", "theirs"]);
  assert.deepEqual(none.at(-1).id, null);
  assert.match(none.at(-1).input, /asked in Claude Code/);
});

test("line numbers are taken off only where Claude Code put them", () => {
  assert.equal(cc.withoutLineNumbers("     1→a\n     2→\n     3→  b"), "a\n\n  b");
  assert.equal(cc.withoutLineNumbers("7\tx\n8\ty\n9"), "x\ny\n");
  for (const t of ["1\ta\n5\tb", "plain text", "1\n2\n3", ""]) assert.equal(cc.withoutLineNumbers(t), t);
});

// ------------------------------------------------------------------ the terminal command
async function start(script, t) {
  const store = connectedStore();
  store.update((s) => (s.accounts.gemini = { key: "g" }) && (s.backups = [{ provider: "gemini", model: "gem", name: "Gem" }]));
  const f = fakeProviders(script);
  const app = createApp({ store, providers: f.providers, port: 0 });
  const port = await app.listen(0);
  t.after(() => app.close());
  const run = (cwd, args, input = "", env = {}) =>
    new Promise((resolve) => {
      const child = spawn(process.execPath, [BIN, ...args], { cwd, env: { ...process.env, ...env, STAYEMBER_PORT: String(port), STAYEMBER_NO_SPAWN: "1", NO_COLOR: "1", STAYEMBER_DATA_DIR: store.dir } });
      let out = "";
      child.stdout.on("data", (d) => (out += d));
      child.stderr.on("data", (d) => (out += d));
      child.stdin.end(input);
      child.on("close", (code) => resolve({ code, out }));
    });
  return { app, port, store, run, calls: f.calls };
}
const out = (ms) => () => {
  throw new ProviderError("limit", "usage limit reached", { provider: "openai", resetsAt: Date.now() + ms });
};

test("stayember pickup: shows the session, carries on, and the backup's work is checked", async (t) => {
  const root = folder({ "app.conf": "port = 8080\nname = demo\n" });
  const s = stuck(root).save();
  const before = sum(s.file);
  const app = await start({ openai: [out(3600_000), { text: "The work holds up." }], gemini: [use("edit_file", { path: "app.conf", old_text: "demo", new_text: "demo2" }), { text: "Name changed." }] }, t);
  const no = await app.run(root, ["pickup"], "y\nn\n", s.env);
  assert.match(no.out, /You asked {4}Change the port to 8080/);
  assert.match(no.out, /Changed {6}app\.conf/);
  assert.match(no.out, /Claude's limit was reached/);
  assert.equal(app.calls.length, 0, "nothing is sent before a yes");

  const r = await app.run(root, ["pickup"], "y\ny\n", s.env);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /Name changed\./);
  assert.equal(read(root, "app.conf"), "port = 8080\nname = demo2\n");
  app.store.update((st) => (st.cooldowns = {})); // the limit is over

  const fresh = await app.run(root, [], "/review\nv\ny\n/review\n", s.env);
  assert.match(fresh.out, /Nobody has checked what a backup did in "Change the port/);
  assert.match(fresh.out, /is back\. While your main model was out, .*Gem.* changed 1 file/);
  assert.match(fresh.out, /- name = demo\n[^\n]*\+ name = demo2/);
  assert.match(fresh.out, /The work holds up\./);
  assert.match(fresh.out, /No backup has done anything here that is still unchecked/);
  assert.match(app.calls.at(-1).messages.at(-1).content, /^Check the work done/);

  const again = await app.run(root, ["pickup"], "y\n", s.env);
  assert.match(again.out, /You already picked this up/);
  assert.equal(sum(s.file), before);
});

test("stayember pickup: undo, keep, another session, and nothing to pick up", async (t) => {
  const root = folder({ "a.txt": "one\n" });
  const app = await start({ openai: [out(3600_000)], gemini: [use("write_file", { path: "a.txt", content: "two\n" }), { text: "Done." }, use("write_file", { path: "a.txt", content: "three\n" }), { text: "Done." }] }, t);
  const config = tmpDir("stayember-claude-");
  const none = await app.run(root, ["pickup"], "y\n", { CLAUDE_CONFIG_DIR: config });
  assert.match(none.out, /There is no Claude Code session in this folder/);
  const s = stuck(root, { config }).save(Date.now() - 60_000);
  const newer = new Session(root, { config });
  newer.user("something else");
  newer.claude("Finished it.").save();
  const wrong = await app.run(folder(), ["pickup"], "y\n", s.env);
  assert.ok(wrong.out.includes(root), "says where there is one");

  const r = await app.run(root, ["pickup"], "o\n2\nonly change a.txt\ny\n/review\nu\nchange it again\ny\n/review\nk\n/review\n", s.env);
  assert.match(r.out, /Claude had finished its last reply/);
  assert.match(r.out, / 1 {2}something else[^]* 2 {2}Change the port/);
  assert.match(r.out, /Put back a\.txt/);
  assert.match(r.out, /Kept as it is/);
  assert.equal(read(root, "a.txt"), "three\n");
  assert.ok(app.calls.some((c) => c.messages.at(-1).content === "only change a.txt"));
  assert.ok(app.calls.every((c) => !JSON.stringify(c.messages).includes("something else")));
});

test("nobody else can read sessions or settle work", async (t) => {
  const app = await start({}, t);
  for (const what of ["claude", "pickup", "unchecked", "settle"]) {
    const res = await fetch(`http://127.0.0.1:${app.port}/api/work/${what}`, { method: "POST", headers: { "Content-Type": "application/json", "X-Stayember-Work": "guess" }, body: "{}" });
    assert.equal(res.status, 403, what);
  }
});
