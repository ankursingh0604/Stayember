import { test } from "node:test";
import assert from "node:assert/strict";
import { cleanLevels, fitLevel, knownLevels } from "../src/effort.js";
import { FREE } from "../src/providers/free.js";
import * as gemini from "../src/providers/gemini.js";
import * as openai from "../src/providers/openai.js";
import * as openrouter from "../src/providers/openrouter.js";
import * as anthropic from "../src/providers/anthropic.js";
import { groq, zai } from "../src/providers/free.js";
import { Engine } from "../src/engine.js";
import { createApp } from "../src/server.js";
import { tmpStore, fakeProviders } from "./helpers.js";

const sse = (chunks) => new Response(chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join(""), { headers: { "Content-Type": "text/event-stream" } });
const chat = () => sse([{ choices: [{ delta: { content: "Hi" }, finish_reason: "stop" }] }]);
const responses = () => sse([{ type: "response.output_text.delta", delta: "Hi" }, { type: "response.completed" }]);
const ask = [{ role: "user", content: "x" }];
async function send(provider, account, model, reply = chat) {
  const bodies = [];
  const events = [];
  const fetchImpl = async (_url, init) => (bodies.push(JSON.parse(init.body)), reply(bodies.length));
  for await (const ev of provider.stream(account, { model, messages: ask }, { fetchImpl })) events.push(ev);
  return { body: bodies.at(-1), bodies, used: events.find((e) => e.type === "meta")?.effort };
}

test("each model gets only its own levels, and a level it lacks becomes the closest lower one", () => {
  assert.deepEqual(knownLevels("gemini", "gemini-4-hydrogen"), ["low", "medium", "high", "xhigh"]);
  assert.deepEqual(knownLevels("gemini", "gemini-3.8-flash"), ["low", "medium", "high"]);
  assert.deepEqual(knownLevels("gemini", "gemini-3.5-flash-lite"), ["minimal", "low", "medium", "high"]);
  assert.deepEqual(knownLevels("zai", "glm-4.7-flash"), ["off", "on"]);
  for (const p of Object.keys(FREE)) for (const m of FREE[p].models) assert.ok(knownLevels(p, m.id).length, m.id);
  assert.deepEqual(knownLevels("local", "llama3.2:3b"), []);
  assert.deepEqual(cleanLevels(["ultra", "high", "none", "low"]), ["off", "low", "high"]);
  assert.equal(fitLevel("xhigh", ["low", "medium", "high"]), "high");
  assert.equal(fitLevel("low", ["off", "medium", "high"]), "medium");
  assert.equal(fitLevel("off", ["low", "high"]), "low");
  assert.equal(fitLevel("high", ["off", "on"]), "on");
  assert.equal(fitLevel("on", ["low", "high"]), "");
  assert.equal(fitLevel("high", []), "");
});

test("every service gets the level in its own words, and nothing without one", async () => {
  const g = await send(gemini, { key: "k", effort: "xhigh" }, "gemini-4-hydrogen");
  assert.equal(g.body.reasoning_effort, "xhigh");
  assert.equal(g.used, "xhigh");
  const plain = await send(gemini, { key: "k", effort: "" }, "gemini-4-hydrogen");
  assert.ok(!("reasoning_effort" in plain.body));
  assert.equal(plain.used, undefined);
  assert.equal((await send(gemini, { key: "k", effort: "off" }, "gemma-4-31b-it")).body.reasoning_effort, "minimal");
  assert.deepEqual((await send(zai, { key: "k", effort: "off" }, "glm-4.7-flash")).body.thinking, { type: "disabled" });
  assert.ok(!("thinking" in (await send(zai, { key: "k" }, "glm-4.7-flash")).body));
  assert.equal((await send(groq, { key: "k", effort: "low" }, "openai/gpt-oss-120b")).body.reasoning_effort, "low");
  const qwen = (await send(groq, { key: "k", effort: "off" }, "qwen/qwen3.8-27b")).body;
  assert.deepEqual([qwen.reasoning_effort, qwen.reasoning_format], ["none", "hidden"]);
  assert.deepEqual((await send(openrouter, { key: "k", effort: "on" }, "a/b:free")).body.reasoning, { enabled: true });
  assert.deepEqual((await send(openrouter, { key: "k", effort: "off" }, "a/b:free")).body.reasoning, { effort: "none" });
  const o = await send(openai, { access_token: "t", effort: "high" }, "gpt-6.2-sol", responses);
  assert.deepEqual(o.body.reasoning, { effort: "high" });
  assert.equal(o.used, "high");
  assert.ok(!("reasoning" in (await send(openai, { access_token: "t" }, "gpt-6.2-sol", responses)).body));
});

test("a level the service refuses is left out and the reply still comes, other refusals are passed on", async () => {
  const refuse = (message) => new Response(JSON.stringify({ error: { message, code: 400 } }), { status: 400 });
  const g = await send(gemini, { key: "k", effort: "high" }, "gemini-4-hydrogen", (n) => (n === 1 ? refuse("Thinking level is unsupported: THINKING_LEVEL_HIGH") : chat()));
  assert.equal(g.bodies.length, 2);
  assert.ok(!("reasoning_effort" in g.body));
  assert.equal(g.used, undefined);
  const o = await send(openai, { access_token: "t", effort: "max" }, "gpt-x", (n) => (n === 1 ? refuse("Unsupported value for reasoning.effort") : responses()));
  assert.equal(o.bodies.length, 2);
  assert.equal(o.used, undefined);
  await assert.rejects(send(gemini, { key: "k", effort: "high" }, "gemini-4-hydrogen", () => refuse("Bad picture")), /Bad picture/);
});

test("levels come from the services that report them", async () => {
  const fetchImpl = async () => Response.json({ models: [{ slug: "gpt-x", visibility: "list", supported_reasoning_levels: [{ effort: "low" }, { effort: "high" }, { effort: "ultra" }] }, { slug: "gpt-y", visibility: "list" }] });
  const list = await openai.listModels({ access_token: "t" }, { fetchImpl });
  assert.deepEqual(list[0].levels, ["low", "high"]);
  assert.ok(!("levels" in list[1]));
  const free = openrouter.pickFreeModels([
    { id: "a/levels:free", supported_parameters: ["reasoning", "reasoning_effort"], reasoning: { supported_efforts: ["high", "medium", "none"] } },
    { id: "a/switch:free", supported_parameters: ["reasoning"], reasoning: { mandatory: false } },
    { id: "a/always:free", supported_parameters: ["reasoning"], reasoning: { mandatory: true } },
    { id: "a/none:free" },
  ]);
  const levels = Object.fromEntries(free.map((m) => [m.id, m.levels]));
  assert.deepEqual(levels, { "a/levels:free": ["off", "medium", "high"], "a/switch:free": ["off", "on"], "a/always:free": [], "a/none:free": [] });
  const caps = (effort, thinking) => ({ capabilities: { effort, thinking: { types: { enabled: { supported: thinking } } } } });
  const yes = { supported: true };
  const makeClient = () => ({ models: { async *list() { yield { id: "new", ...caps({ supported: true, low: yes, high: yes, max: yes, medium: yes, xhigh: null }, false) }; yield { id: "old", ...caps({ supported: false }, true) }; } } });
  const claude = await anthropic.listModels({ key: "k" }, { makeClient });
  assert.deepEqual(claude.map((m) => m.levels), [["low", "medium", "high", "max"], ["off", "on"]]);
});

test("the Claude API gets the effort, or thinking on and off", async () => {
  const sent = [];
  const stream = (params) => {
    sent.push(params);
    return { async *[Symbol.asyncIterator]() { yield { type: "content_block_delta", delta: { type: "text_delta", text: "Hi" } }; }, finalMessage: async () => ({ stop_reason: "end_turn" }) };
  };
  const makeClient = () => ({ beta: { messages: { stream } }, messages: { stream } });
  for (const effort of ["high", "on", "off", ""]) for await (const _ of anthropic.stream({ key: "k", effort }, { model: "m", messages: ask }, { makeClient }));
  assert.deepEqual(sent.map((p) => p.output_config || p.thinking), [{ effort: "high" }, { type: "enabled", budget_tokens: 16_000 }, { type: "disabled" }, undefined]);
});

test("a picked level is used in Stayember, kept per account and never sent for other apps", async () => {
  const store = tmpStore();
  store.update((s) => {
    s.accounts.gemini = { key: "k", free: true };
    s.primary = { provider: "gemini", model: "gemini-3.8-flash", name: "Gemini 3.8 Flash" };
    s.settings.efforts = { gemini: "xhigh" };
  });
  const seen = [];
  const { providers } = fakeProviders({});
  providers.gemini.stream = async function* (acct) {
    seen.push(acct.effort);
    if (acct.effort) yield { type: "meta", effort: acct.effort };
    yield { type: "text", text: "Hi" };
    yield { type: "finish", reason: "stop" };
  };
  const engine = new Engine(store, { providers });
  assert.deepEqual((await engine.complete({ messages: ask })).exact, { effort: "high" });
  await engine.complete({ messages: ask, external: true });
  assert.deepEqual(seen, ["high", undefined]);
});

test("the screen gets each model's levels, and the setting is checked", async (t) => {
  const store = tmpStore();
  store.update((s) => {
    s.accounts.gemini = { key: "k", free: true };
    s.accounts.openai = { access_token: "t", expires_at: Date.now() + 3600_000 };
    s.accounts.local = { model: "llama3.2:3b", name: "Llama 3.2 3B" };
    s.primary = { provider: "openai", model: "gpt-x" };
    s.backups = [{ provider: "gemini", model: "gemini-4-hydrogen" }, { provider: "local", model: "llama3.2:3b" }];
  });
  const { providers } = fakeProviders({});
  let asked = 0;
  providers.openai.listModels = async () => (asked++, [{ id: "gpt-x", name: "X", levels: ["low", "high"] }]);
  const app = createApp({ store, providers, port: 0, autoStartTasks: false });
  const base = `http://127.0.0.1:${await app.listen(0)}`;
  t.after(() => app.close());
  const set = (effort) => fetch(`${base}/api/settings`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ effort }) });
  const chain = async () => (await (await fetch(`${base}/api/chain`)).json()).chain;
  assert.equal((await set({ provider: "openai", level: "high" })).status, 200);
  assert.equal((await set({ provider: "openai", level: "turbo" })).status, 400);
  assert.equal((await set({ provider: "nobody", level: "high" })).status, 400);
  assert.equal((await set({ provider: "claude-code", level: "off" })).status, 400);
  assert.equal((await set(null)).status, 400);
  assert.deepEqual((await chain()).map((n) => [n.levels, n.effort]), [[["low", "high"], "high"], [["low", "medium", "high", "xhigh"], ""], [[], ""]]);
  await chain();
  assert.equal(asked, 1);
  await set({ provider: "claude-code", level: "max" });
  assert.equal(store.state.settings.claudeEffort, "max");
  await set({ provider: "openai", level: "" });
  assert.equal((await chain())[0].effort, "");
});
