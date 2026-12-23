import { test } from "node:test";
import assert from "node:assert/strict";
import { Engine } from "../src/engine.js";
import { connectedStore, fakeProviders } from "./helpers.js";

function setup(script) {
  const store = connectedStore();
  let now = 1_700_000_000_000;
  const fake = fakeProviders(script);
  const engine = new Engine(store, { providers: fake.providers, now: () => now });
  return { store, engine, fake, tick: (ms) => (now += ms) };
}

const ask = { messages: [{ role: "user", content: "hi" }] };

test("uses the main account when it works", async () => {
  const { engine } = setup({ openai: [{ text: "hello" }] });
  const r = await engine.complete(ask);
  assert.equal(r.content, "hello");
  assert.equal(r.target.role, "main");
});

test("limit on the main account switches to the first free backup in the same request", async () => {
  const { engine, store, fake } = setup({ openai: [{ error: "limit" }], openrouter: [{ text: "free" }] });
  const r = await engine.complete(ask);
  assert.equal(r.content, "free");
  assert.equal(r.label, "GLM 4.5 Air (free)");
  assert.equal(fake.calls[1].messages[0].content, "hi", "backup gets the same conversation");
  assert.equal(store.state.activity[0].type, "switch");
  assert.match(store.state.activity[0].text, /Switched to GLM 4.5 Air/);
});

test("every free backup is tried once, then 'out' with a retry time", async () => {
  const { engine, fake } = setup({ openai: [{ error: "limit" }], openrouter: [{ error: "limit" }, { error: "limit" }] });
  await assert.rejects(engine.complete(ask), (e) => e.kind === "out" && e.nextTryAt > 0);
  assert.deepEqual(
    fake.calls.map((c) => c.model),
    ["gpt-x", "z-ai/glm-4.5-air:free", "deepseek/deepseek-chat:free", "qwen/qwen3:free"],
  );
});

test("cooled-down models are skipped until their cooldown ends, then main is tried first again", async () => {
  const { engine, fake, tick, store } = setup({
    openai: [{ error: "limit" }, { text: "back" }],
    openrouter: [{ text: "a" }, { text: "b" }],
  });
  await engine.complete(ask);
  await engine.complete(ask); // main still cooling -> straight to the backup
  assert.deepEqual(fake.calls.map((c) => c.provider), ["openai", "openrouter", "openrouter"]);
  tick(30 * 60_000);
  const r = await engine.complete(ask);
  assert.equal(r.content, "back");
  assert.equal(store.state.activity[0].type, "back");
});

test("signed-out or down main account also fails over instead of stopping", async () => {
  for (const kind of ["auth", "transient"]) {
    const { engine } = setup({ openai: [{ error: kind }], openrouter: [{ text: "ok" }] });
    assert.equal((await engine.complete(ask)).content, "ok");
  }
});

test("failure after part of the reply is marked partial and the model is cooled", async () => {
  const { engine, store } = setup({ openai: [{ text: "par", error: "limit" }] });
  await assert.rejects(engine.complete(ask), (e) => e.partial === true);
  assert.ok(store.state.cooldowns.openai > 0);
});

test("chosen backups are used in order, and can be another connected account", async () => {
  const { engine, store, fake } = setup({ openai: [{ error: "limit" }], gemini: [{ text: "gem" }] });
  store.update((s) => {
    s.accounts.gemini = { key: "g" };
    s.backups = [{ provider: "gemini", model: "gemini-flash", name: "Gemini Flash" }];
  });
  const r = await engine.complete(ask);
  assert.equal(r.content, "gem");
  assert.equal(fake.calls[1].model, "gemini-flash");
});

test("tool calls are assembled from streamed pieces", async () => {
  const { engine } = setup({ openai: [{ tool: { id: "call_1", name: "read_file", arguments: '{"path":"a"}' } }] });
  const r = await engine.complete({ ...ask, tools: [{ type: "function", function: { name: "read_file", parameters: {} } }] });
  assert.equal(r.finish_reason, "tool_calls");
  assert.deepEqual(r.tool_calls, [{ id: "call_1", type: "function", function: { name: "read_file", arguments: '{"path":"a"}' } }]);
});

test("no account connected gives a clear error", async () => {
  const { engine, store } = setup({});
  store.update((s) => {
    s.accounts = {};
    s.primary = null;
  });
  await assert.rejects(engine.complete(ask), /Connect an AI account/);
});

test("a backup made the main model isn't listed as its own backup", async () => {
  const { engine, store } = setup();
  store.update((s) => {
    s.primary = { provider: "openai", model: "gpt-x" };
    s.backups = [{ provider: "openai", model: "gpt-x", name: "GPT X" }, { provider: "openrouter", model: "a:free", name: "A" }];
  });
  assert.deepEqual((await engine.chain()).map((t) => `${t.role} ${t.model}`), ["main gpt-x", "backup a:free"]);
});
