import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { Readable, Writable } from "node:stream";
import * as cc from "../src/providers/claudecode.js";
import { Engine } from "../src/engine.js";
import { connectedStore, fakeProviders, tmpDir } from "./helpers.js";

// A fake `claude` process that prints the given stream-json lines.
function fakeSpawn(lines, record = {}) {
  return (bin, args) => {
    record.bin = bin;
    record.args = args;
    const child = new EventEmitter();
    child.stdout = Readable.from(lines.map((l) => `${JSON.stringify(l)}\n`));
    child.stderr = Readable.from([]);
    record.stdin = "";
    child.stdin = new Writable({
      write(c, _e, cb) {
        record.stdin += c;
        cb();
      },
    });
    child.killed = false;
    child.kill = () => {
      child.killed = true;
      record.killed = true;
    };
    child.stdout.on("end", () => setImmediate(() => child.emit("close", 0)));
    return child;
  };
}

async function collect(gen) {
  const out = [];
  for await (const x of gen) out.push(x);
  return out;
}

const delta = (text) => ({ type: "stream_event", parent_tool_use_id: null, event: { type: "content_block_delta", delta: { type: "text_delta", text } } });
const msgs = [{ role: "user", content: "hello" }];

test("streams text from the user's own Claude Code and passes safe flags", async () => {
  const rec = {};
  const out = await collect(
    cc.stream({}, { model: "sonnet", messages: msgs }, { spawnImpl: fakeSpawn([delta("Hi"), delta(" there"), { type: "result", subtype: "success", is_error: false }], rec) }),
  );
  assert.deepEqual(out, [{ type: "text", text: "Hi" }, { type: "text", text: " there" }, { type: "finish", reason: "stop" }]);
  assert.equal(rec.bin, "claude");
  assert.ok(rec.args.includes("-p"));
  assert.deepEqual(rec.args.slice(rec.args.indexOf("--tools"), rec.args.indexOf("--tools") + 3), ["--tools", "WebSearch", "WebFetch"]);
  assert.deepEqual(rec.args.slice(-2), ["--model", "sonnet"]);
  assert.match(rec.stdin, /hello/);
});

test("plan limit (rate_limit_event rejected) stops the run and carries the reset time", async () => {
  const rec = {};
  const resetsAt = 1_800_000_000;
  await assert.rejects(
    collect(cc.stream({}, { messages: msgs }, { spawnImpl: fakeSpawn([{ type: "rate_limit_event", rate_limit_info: { status: "rejected", resetsAt } }], rec) })),
    (e) => e.kind === "limit" && e.resetsAt === resetsAt * 1000,
  );
  assert.equal(rec.killed, true, "Claude Code is not left waiting for the reset");
});

test("what Claude Code says about the plan is passed on, with each reply and when the plan is out", async () => {
  const info = (status, utilization) => ({ type: "rate_limit_event", rate_limit_info: { status, resetsAt: 1_800_000_000, rateLimitType: "five_hour", unifiedWindows: { five_hour: { utilization, resetsAt: 1_800_000_000, status } } } });
  const usage = (used) => ({ type: "usage", usage: { windows: [{ id: "five_hour", used, resetsAt: 1_800_000_000_000 }] } });
  const done = { type: "result", subtype: "success", is_error: false };
  const out = await collect(cc.stream({}, { messages: msgs }, { spawnImpl: fakeSpawn([info("allowed", 0.42), delta("Hi"), done]) }));
  assert.deepEqual(out, [usage(42), { type: "text", text: "Hi" }, { type: "finish", reason: "stop" }]);
  const seen = [];
  await assert.rejects(async () => {
    for await (const ev of cc.stream({}, { messages: msgs }, { spawnImpl: fakeSpawn([info("rejected", 1)]) })) seen.push(ev);
  }, (e) => e.kind === "limit" && e.resetsAt === 1_800_000_000_000);
  assert.deepEqual(seen, [usage(100)]);
});

test("Claude Code waiting on a usage limit is also treated as the limit", async () => {
  await assert.rejects(
    collect(cc.stream({}, { messages: msgs }, { spawnImpl: fakeSpawn([{ type: "system", subtype: "api_retry", error: "rate_limit", usage_limit: { resets_at: 1_800_000_000 } }]) })),
    (e) => e.kind === "limit" && e.resetsAt === 1_800_000_000_000,
  );
});

test("signed-out Claude Code is an auth error", async () => {
  await assert.rejects(
    collect(
      cc.stream({}, { messages: msgs }, {
        spawnImpl: fakeSpawn([{ type: "assistant", error: "authentication_failed", message: { content: [{ type: "text", text: "Not signed in" }] } }]),
      }),
    ),
    (e) => e.kind === "auth",
  );
});

test("a run that ends without a result is a transient error", async () => {
  await assert.rejects(collect(cc.stream({}, { messages: msgs }, { spawnImpl: fakeSpawn([delta("partial")]) })), (e) => e.kind === "transient");
});

test("history and instructions become one prompt", () => {
  const p = cc.toPrompt([
    { role: "system", content: "Be careful" },
    { role: "user", content: "Q1" },
    { role: "assistant", content: "A1" },
    { role: "user", content: "Q2" },
  ]);
  assert.match(p, /<instructions>\nBe careful/);
  assert.match(p, /User: Q1\nAssistant: A1/);
  assert.ok(p.indexOf("Q2") > p.indexOf("</conversation_so_far>"));
});

test("engine: Claude plan runs out, work moves to a free model, and goes back to Claude at its reset time", async () => {
  const store = connectedStore();
  store.update((s) => {
    s.accounts["claude-code"] = { connectedAt: 1 };
    s.primary = { provider: "claude-code", model: "", name: "Claude Code default" };
  });
  let now = 1_700_000_000_000;
  const resetAt = now + 2 * 3600_000;
  const fake = fakeProviders({ openrouter: [{ text: "free 1" }, { text: "free 2" }] });
  let claudeCalls = 0;
  fake.providers["claude-code"] = {
    supportsTools: false,
    async *stream() {
      claudeCalls++;
      if (claudeCalls === 1) {
        const e = new (await import("../src/errors.js")).ProviderError("limit", "Your Claude plan limit is reached.", {});
        e.resetsAt = resetAt;
        throw e;
      }
      yield { type: "text", text: "claude again" };
      yield { type: "finish", reason: "stop" };
    },
  };
  const engine = new Engine(store, { providers: fake.providers, now: () => now });
  const ask = { messages: msgs };
  assert.equal((await engine.complete(ask)).content, "free 1");
  assert.equal(store.state.cooldowns["claude-code"], resetAt);
  now = resetAt - 60_000;
  assert.equal((await engine.complete(ask)).content, "free 2", "still on the backup before the reset");
  now = resetAt + 1;
  assert.equal((await engine.complete(ask)).content, "claude again", "back on Claude right after the reset");
  assert.equal(store.state.activity[0].type, "back");
});

test("engine: requests with tool calls skip Claude Code", async () => {
  const store = connectedStore();
  store.update((s) => {
    s.accounts["claude-code"] = { connectedAt: 1 };
    s.primary = { provider: "claude-code", model: "" };
  });
  const fake = fakeProviders({ openrouter: [{ text: "free" }] });
  fake.providers["claude-code"] = { supportsTools: false, async *stream() { throw new Error("should not be called"); } };
  const engine = new Engine(store, { providers: fake.providers });
  const r = await engine.complete({ messages: msgs, tools: [{ type: "function", function: { name: "x" } }] });
  assert.equal(r.content, "free");
});

// A fake process that prints raw text and exits with a code.
function textSpawn(byArgs) {
  return (bin, args) => {
    const key = args.join(" ");
    const { out = "", code = 0 } = byArgs[key] || { code: 1 };
    const child = new EventEmitter();
    child.stdout = Readable.from(out ? [out] : []);
    child.stderr = Readable.from([]);
    child.stdin = new Writable({ write: (_c, _e, cb) => cb() });
    child.kill = () => {};
    child.stdout.on("end", () => setImmediate(() => child.emit("close", code)));
    return child;
  };
}

test("setup check says which step is missing: install, then sign-in", async () => {
  await assert.rejects(cc.checkInstalled({}, { spawnImpl: textSpawn({}) }), (e) => e.step === "install");
  await assert.rejects(
    cc.checkInstalled({}, { spawnImpl: textSpawn({ "--version": { out: "2.1.349" }, "auth status --json": { out: '{"loggedIn":false}' } }) }),
    (e) => e.step === "login",
  );
  const ok = await cc.checkInstalled({}, { spawnImpl: textSpawn({ "--version": { out: "2.1.349\n" }, "auth status --json": { out: '{"loggedIn":true,"authMethod":"claude.ai"}' } }) });
  assert.equal(ok.version, "2.1.349");
});

test("sign-in runs Claude Code's own login and returns the link it prints", async () => {
  const rec = {};
  const spawnImpl = (bin, args) => {
    rec.args = args;
    return textSpawn({ "auth login --claudeai": { out: "Opening browser to sign in…\nIf the browser didn't open, visit:\nhttps://claude.ai/oauth/authorize?code=abc\nPaste code here if prompted > " } })(bin, args);
  };
  const { url } = await cc.startLogin({}, { spawnImpl });
  assert.deepEqual(rec.args, ["auth", "login", "--claudeai"]);
  assert.equal(url, "https://claude.ai/oauth/authorize?code=abc");
  cc.stopLogin();
});

const start = (model) => ({ type: "stream_event", parent_tool_use_id: null, event: { type: "message_start", message: { model } } });
const hookOut = (stdout) => ({ type: "system", subtype: "hook_response", hook_event: "Stop", stdout });
const done = { type: "result", subtype: "success", is_error: false };

test("reports the exact model and effort, and passes the chosen effort", async () => {
  const cwd = tmpDir("stayember work-");
  const rec = {};
  const lines = [start("claude-opus-5-6"), delta("Hi"), hookOut("some other hook"), hookOut("stayember-effort:high"), done];
  const out = await collect(cc.stream({ effort: "xhigh", version: "2.1.355 (Claude Code)" }, { model: "opus", messages: msgs }, { cwd, spawnImpl: fakeSpawn(lines, rec) }));
  assert.deepEqual(out.filter((e) => e.type === "meta"), [{ type: "meta", model: "claude-opus-5-6" }, { type: "meta", effort: "high" }]);
  assert.equal(rec.args[rec.args.indexOf("--effort") + 1], "xhigh");
  const file = rec.args[rec.args.indexOf("--settings") + 1];
  assert.doesNotMatch(file, /[\s\\/]/, "a plain word, safe in the Windows shell");
  assert.ok(JSON.parse(fs.readFileSync(path.join(cwd, file), "utf8")).hooks.Stop);
});

test("no effort flag by default or for a bad value, and no report options on an old Claude Code", async () => {
  const cwd = tmpDir("stayember-work-");
  for (const acct of [{ version: "2.1.100" }, { effort: "high & calc" }]) {
    const rec = {};
    await collect(cc.stream(acct, { messages: msgs }, { cwd, spawnImpl: fakeSpawn([delta("Hi"), done], rec) }));
    for (const flag of ["--effort", "--settings", "--include-hook-events"]) assert.ok(!rec.args.includes(flag), flag);
  }
});

test("engine: a limit after the model is named but before any text still fails over cleanly", async () => {
  const store = connectedStore();
  store.update((s) => {
    s.accounts["claude-code"] = { connectedAt: 1 };
    s.primary = { provider: "claude-code", model: "opus", name: "Opus" };
    s.settings.claudeEffort = "low";
  });
  const { ProviderError } = await import("../src/errors.js");
  const fake = fakeProviders({ openrouter: [{ text: "free" }] });
  let calls = 0;
  let effort;
  fake.providers["claude-code"] = {
    async *stream(acct) {
      effort = acct.effort;
      yield { type: "meta", model: "claude-opus-5-6" };
      if (!calls++) throw new ProviderError("limit", "out", {});
      yield { type: "text", text: "claude" };
      yield { type: "meta", effort: "low" };
      yield { type: "finish", reason: "stop" };
    },
  };
  const engine = new Engine(store, { providers: fake.providers });
  const first = await engine.complete({ messages: msgs });
  assert.equal(first.content, "free");
  assert.equal(first.exact, null, "the backup's reply isn't labelled with Claude's model");
  store.update((s) => (s.cooldowns = {}));
  const second = await engine.complete({ messages: msgs });
  assert.deepEqual(second.exact, { model: "claude-opus-5-6", effort: "low" });
  assert.deepEqual(store.state.lastUsed.exact, second.exact);
  assert.equal(effort, "low");
});

// What Claude Code 2.1.357 prints when a reply breaks off: the message ends without a reason,
// and then the whole reply is written again, in new words.
const inside = (event) => ({ type: "stream_event", parent_tool_use_id: null, event });
const begin = inside({ type: "message_start", message: { model: "claude-x" } });
const broken = [begin, delta("One two"), inside({ type: "message_stop" })];
const again = (attempt) => ({ type: "system", subtype: "api_retry", attempt, max_retries: 300, error: "unknown" });
const texts = (out) => out.filter((e) => e.type === "text").map((e) => e.text).join("");

test("chat: a reply Claude Code starts again isn't shown twice, the next try carries it on", async () => {
  const said = { type: "assistant", message: { content: [{ type: "text", text: "One, two, three" }] } };
  const result = { type: "result", subtype: "success", is_error: false };
  for (const rest of [[again(1), begin, delta("One, two, three"), result], [said, result], [begin, delta("One"), result], []]) {
    let text = "";
    await assert.rejects(
      async () => {
        for await (const ev of cc.stream({}, { messages: msgs }, { spawnImpl: fakeSpawn([...broken, ...rest]) })) if (ev.type === "text") text += ev.text;
      },
      (e) => e.kind === "transient" && /cut off/.test(e.message),
    );
    assert.equal(text, "One two");
  }
  // A used-up plan is still told apart.
  const limit = { type: "rate_limit_event", rate_limit_info: { status: "rejected", resetsAt: 1_900_000_000 } };
  await assert.rejects(collect(cc.stream({}, { messages: msgs }, { spawnImpl: fakeSpawn([...broken, limit]) })), (e) => e.kind === "limit" && e.resetsAt === 1_900_000_000_000);
});

test("folder work: Claude Code goes on after a break, and its text is shown once", async () => {
  const run = (full) => {
    const dir = tmpDir();
    const lines = [...broken, again(1), begin, delta(full), { type: "assistant", message: { content: [{ type: "text", text: full }] } }, inside({ type: "message_delta", delta: { stop_reason: "end_turn" } }), { type: "result", subtype: "success", is_error: false }];
    return collect(cc.stream({ workdir: dir, version: "2.1.357" }, { messages: msgs, work: { cwd: dir, unseen: msgs, hook: { url: "http://x", secret: "s" } } }, { spawnImpl: fakeSpawn(lines) }));
  };
  assert.equal(texts(await run("One two three")), "One two three");
  assert.equal(texts(await run("Un, deux")), "One two\n\nUn, deux");
});

test("when Claude can't be reached, the next model gets the request after a few tries", async () => {
  const rec = {};
  await assert.rejects(collect(cc.stream({}, { messages: msgs }, { spawnImpl: fakeSpawn([again(1), again(2), again(3), again(4), again(5)], rec) })), (e) => e.kind === "transient" && e.status === 503);
  assert.ok(rec.killed);
  const out = await collect(cc.stream({}, { messages: msgs }, { spawnImpl: fakeSpawn([again(1), begin, delta("Hi"), { type: "result", subtype: "success", is_error: false }]) }));
  assert.equal(texts(out), "Hi");
});
