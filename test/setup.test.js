// The setup guide's server side: the model list, saving up to 3 picks, and testing a pick.
import { test } from "node:test";
import assert from "node:assert/strict";
import { buildCatalog } from "../src/catalog.js";
import { createApp } from "../src/server.js";
import { FREE } from "../src/providers/free.js";
import { fakeProviders, tmpStore } from "./helpers.js";

const totalmem = () => 16 * 2 ** 30;
const catalog = (state, providers) => buildCatalog({ state: { accounts: {}, primary: null, backups: [], ...state }, providers, account: async () => ({}), totalmem, waitMs: 100 });

async function appWith(t, script = {}) {
  const store = tmpStore();
  const fp = fakeProviders(script);
  for (const p of ["zai", "groq", "local", "online"]) {
    const calls = script[p] || [];
    fp.providers[p] = { async *stream() { const s = calls.shift(); if (s instanceof Error) throw s; yield { type: "text", text: s }; } };
  }
  const app = createApp({ store, providers: fp.providers, autoStartTasks: false });
  const base = `http://127.0.0.1:${await app.listen(0)}`;
  t.after(() => app.close());
  const post = async (p, b) => {
    const res = await fetch(base + p, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(b) });
    return { status: res.status, body: await res.json() };
  };
  return { app, store, post, base };
}

test("the list has every free model, and says what each better one runs on", async () => {
  const { providers } = fakeProviders();
  const c = await catalog({}, providers);
  const free = c.models.filter((m) => m.tier === "free").map((m) => m.provider);
  for (const p of ["gemini", "zai", "groq", "openrouter", "local", "online"]) assert.ok(free.includes(p), p);
  const needs = Object.fromEntries(c.models.filter((m) => m.tier === "own").map((m) => [m.name, m.needs]));
  assert.equal(needs["Claude Opus"], "plan");
  assert.equal(needs["GPT-6.3 Astra"], "plan");
  assert.equal(needs["Gemini 4 Carbon"], "key");
  // Stayember sells nothing: every model is free, or runs on the user's own plan or key.
  assert.ok(c.models.every((m) => (m.tier === "free" ? !m.needs : ["plan", "key"].includes(m.needs))));
  assert.ok(!/price|payment|paid/i.test(JSON.stringify(c)));
  assert.equal(new Set(c.models.map((m) => `${m.provider}|${m.model}`)).size, c.models.length);
});

test("the list still loads when OpenRouter doesn't answer, and says what is missing", async () => {
  const { providers } = fakeProviders();
  providers.openrouter.listFreeModels = () => new Promise(() => {});
  const c = await catalog({}, providers);
  assert.deepEqual(c.missing, ["openrouter"]);
  assert.ok(c.models.length > 5);
});

test("a connected ChatGPT account shows its own models, and what is in use stays on the list", async () => {
  const { providers } = fakeProviders();
  const c = await catalog({ accounts: { openai: {}, "claude-code": {} }, primary: { provider: "claude-code", model: "", name: "Default model" } }, providers);
  assert.deepEqual(c.models.filter((m) => m.provider === "openai").map((m) => m.model), ["openai-model"]);
  assert.ok(c.models.some((m) => m.name === "Claude (default)" && m.needs === "plan" && m.connected));
});

test("saving picks sets the main model and backups in order, and three free models are enough", async (t) => {
  const { app, store, post } = await appWith(t);
  store.update((s) => {
    s.accounts = { gemini: { key: "g", free: true, models: FREE.gemini.models }, groq: { key: "q", free: true, models: FREE.groq.models }, openrouter: { key: "o" } };
  });
  const picks = [
    { provider: "groq", model: "openai/gpt-oss-120b" },
    { provider: "openrouter", model: "z-ai/glm-4.5-air:free", name: "GLM 4.5 Air" },
    { provider: "gemini", model: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen" },
  ];
  const r = await post("/api/setup", { picks });
  assert.equal(r.status, 200);
  assert.equal(r.body.onboarded, true);
  assert.deepEqual((await app.engine.chain()).map((x) => [x.role, x.model]), [["main", "openai/gpt-oss-120b"], ["backup", "z-ai/glm-4.5-air:free"], ["backup", "gemini-4-hydrogen"]]);
});

test("picks that aren't connected, or cost money on a free account, are refused and change nothing", async (t) => {
  const { store, post } = await appWith(t);
  store.update((s) => (s.accounts = { openrouter: { key: "o" }, groq: { key: "q", models: FREE.groq.models } }));
  for (const pick of [{ provider: "claude-code", model: "opus" }, { provider: "openrouter", model: "openai/gpt-6.3-astra" }, { provider: "groq", model: "other" }, { provider: "constructor", model: "x" }]) {
    assert.equal((await post("/api/setup", { picks: [pick] })).status, 400, pick.model);
  }
  assert.equal((await post("/api/setup", { picks: [] })).status, 400);
  assert.equal(store.state.primary, null);
  assert.equal(store.state.onboardedAt, undefined);
});

test("testing a pick returns its real answer, or the reason it failed", async (t) => {
  const { store, post } = await appWith(t, { groq: ["Ready when you are.", new Error("model is down")] });
  store.update((s) => (s.accounts.groq = { key: "q", models: FREE.groq.models }));
  const pick = { provider: "groq", model: "openai/gpt-oss-120b" };
  assert.equal((await post("/api/setup/test", pick)).body.text, "Ready when you are.");
  const bad = await post("/api/setup/test", pick);
  assert.equal(bad.status, 400);
  assert.match(bad.body.error, /model is down/);
});

test("setup offers a connected model from another account when only one is picked", async () => {
  const { spareFor } = await import("../public/onboarding.js");
  const neon = { provider: "gemini", model: "neon", needs: "key", connected: true };
  const free = { provider: "gemini", model: "lite", connected: true };
  const opus = { provider: "claude-code", model: "opus", needs: "plan", connected: true };
  const off = { provider: "groq", model: "oss", connected: false };
  const online = { provider: "online", model: "x", connected: true };
  assert.equal(spareFor([neon], [free, off, online, opus]), opus);
  assert.equal(spareFor([opus], [free, neon, opus]), free);
  assert.equal(spareFor([neon], [free, off]), free, "the same account is better than nothing");
  assert.equal(spareFor([free], [free, neon, off, online]), null, "never one the service bills for");
});
