import { test } from "node:test";
import assert from "node:assert/strict";
import { FREE, checkFree, streamFree } from "../src/providers/free.js";
import { errorFromResponse } from "../src/errors.js";
import { createApp } from "../src/server.js";
import { fakeProviders, connectedStore } from "./helpers.js";

const sse = (text) =>
  new Response(`data: ${JSON.stringify({ choices: [{ delta: { content: text }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`, { headers: { "Content-Type": "text/event-stream" } });
const fail = (status, message) => new Response(JSON.stringify({ error: { message } }), { status });
const ask = async (gen) => {
  let out = "";
  for await (const ev of gen) out += ev.text || "";
  return out;
};

test("free key check: asks each model a real question and keeps the ones that answer", async () => {
  const seen = [];
  const fetchImpl = async (url, init) => {
    const { model } = JSON.parse(init.body);
    seen.push([url, init.headers.Authorization, model]);
    if (model === "gemini-4-hydrogen") return fail(429, "Quota exceeded"); // busy, but the key works
    if (model === "gemini-3.8-flash") return fail(404, "no such model");
    return sse("OK");
  };
  const models = await checkFree("gemini", "k1", { fetchImpl });
  assert.deepEqual(models.map((m) => m.id), ["gemini-4-hydrogen", "gemini-3.5-flash-lite"]);
  assert.equal(seen.length, 3);
  assert.deepEqual(seen[0].slice(0, 2), ["https://generativelanguage.googleapis.com/v1beta/openai/chat/completions", "Bearer k1"]);
});

test("free key check: a wrong key and a dead connection each get a plain message", async () => {
  await assert.rejects(checkFree("groq", "bad", { fetchImpl: async () => fail(401, "Invalid API Key") }), (e) => e.kind === "auth" && /didn't work/.test(e.message));
  await assert.rejects(checkFree("gemini", "bad", { fetchImpl: async () => fail(400, "API key not valid. Please pass a valid API key.") }), /didn't work/);
  await assert.rejects(checkFree("zai", "k", { fetchImpl: async () => { throw new TypeError("fetch failed"); } }), /Couldn't reach/);
});

test("free backups refuse models outside the free list and shorten long chats for Groq", async () => {
  await assert.rejects(ask(streamFree("gemini", { key: "k" }, { model: "gemini-4-neon", messages: [] }, {})), /Only free models/);
  let sent;
  const fetchImpl = async (_u, init) => ((sent = JSON.parse(init.body)), sse("ok"));
  const messages = [{ role: "user", content: `START ${"y".repeat(60_000)} END` }];
  await ask(streamFree("groq", { key: "k" }, { model: "openai/gpt-oss-120b", messages }, { fetchImpl }));
  assert.ok(sent.messages[0].content.length <= FREE.groq.maxPrompt);
  assert.match(sent.messages[0].content, /left out to fit/);
  await ask(streamFree("gemini", { key: "k" }, { model: "gemini-3.8-flash", messages }, { fetchImpl }));
  assert.equal(sent.messages[0].content.length, messages[0].content.length);
});

test("Gemini's wait time, written in its message, becomes the retry time", async () => {
  const e = await errorFromResponse(fail(429, "Quota exceeded. Please retry in 34.07s."), "gemini");
  assert.ok(Math.abs(e.resetsAt - Date.now() - 34_070) < 1000);
});

test("Gemini's long quota text becomes one sentence, and a model without a free tier says it needs billing", async () => {
  const google = (limit) => `You exceeded your current quota, please check your plan and billing details. For more information on this error, head to: https://ai.google.dev/gemini-api/docs/rate-limits.\n* Quota exceeded for metric: generativelanguage.googleapis.com/generate_content_free_tier_requests, limit: ${limit}, model: gemini-4-neon\nPlease retry in 34.07s.`;
  const used = await errorFromResponse(fail(429, google(20)), "gemini");
  assert.equal(used.message, "Gemini's usage limit for this model is reached for now.");
  assert.ok(Math.abs(used.resetsAt - Date.now() - 34_070) < 1000);
  const billed = await errorFromResponse(fail(429, google(0)), "gemini");
  assert.match(billed.message, /needs a key with billing turned on/);
  assert.equal(billed.kind, "limit", "a backup takes over");
  assert.equal(billed.resetsAt, undefined, "trying again in 34 seconds would not help");
});

async function appWith(t, { store = connectedStore(), script = {}, checkFreeKey, extra = {} } = {}) {
  const fp = fakeProviders(script);
  Object.assign(fp.providers, { zai: fp.providers.anthropic, groq: fp.providers.anthropic }, extra);
  const app = createApp({ store, providers: fp.providers, port: 0, autoStartTasks: false, checkFreeKey });
  const base = `http://127.0.0.1:${await app.listen(0)}`;
  t.after(() => app.close());
  const post = (p, b) => fetch(base + p, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(b) });
  return { app, store, post, fp };
}

test("connecting free models puts them in the backup chain, the strongest first", async (t) => {
  const { app, store, post } = await appWith(t, { checkFreeKey: async (p) => FREE[p].models });
  assert.equal((await post("/api/free/connect", { provider: "groq", key: "gsk_1" })).status, 200);
  await post("/api/free/connect", { provider: "gemini", key: "g1" });
  const st = await (await post("/api/free/connect", { provider: "zai", key: "z1" })).json();
  assert.ok(!JSON.stringify(st).includes("gsk_1")); // keys never go to the page
  assert.equal(store.state.primary.provider, "openai"); // the main model stays the main model
  const chain = await app.engine.chain();
  assert.deepEqual(chain.map((x) => x.provider), ["openai", "gemini", "gemini", "openrouter", "openrouter", "openrouter", "zai", "zai", "groq", "groq", "gemini"]);
  assert.equal(chain.at(-1).model, "gemini-3.5-flash-lite", "the small one only when the others are out");
  // A free model can be the main one too, but only the free models on the list.
  assert.equal((await post("/api/primary", { provider: "groq", model: "paid-model" })).status, 400);
  assert.equal((await post("/api/primary", { provider: "groq" })).status, 200);
  assert.equal(store.state.primary.model, FREE.groq.models[0].id);
});

test("when the main plan runs out, the connected free model answers", async (t) => {
  const { app, post } = await appWith(t, {
    checkFreeKey: async () => FREE.gemini.models,
    script: { openai: [{ error: "limit" }], gemini: [{ text: "from gemini" }] },
  });
  await post("/api/free/connect", { provider: "gemini", key: "g1" });
  const r = await app.engine.complete({ messages: [{ role: "user", content: "hi" }] });
  assert.equal(r.content, "from gemini");
  assert.equal(r.target.model, "gemini-4-hydrogen");
});

test("a key that fails is not saved, and a Gemini main-account key is never used as an automatic backup", async (t) => {
  const store = connectedStore();
  store.update((s) => (s.accounts.gemini = { key: "maybe-paid" }));
  const { app, post } = await appWith(t, { store, checkFreeKey: async () => { throw new Error("nope"); } });
  assert.equal((await post("/api/free/connect", { provider: "groq", key: "x" })).status, 400);
  assert.equal(store.state.accounts.groq, undefined);
  assert.equal((await post("/api/free/connect", { provider: "constructor", key: "x" })).status, 400);
  assert.ok(!(await app.engine.chain()).some((x) => x.provider === "gemini"));
});

test("the Claude account's email is not kept or sent to the page", async (t) => {
  const store = connectedStore();
  store.update((s) => (s.accounts["claude-code"] = { version: "2", email: "a@example.com" }));
  const { app } = await appWith(t, { store });
  assert.equal(store.state.accounts["claude-code"].email, undefined);
  assert.equal(store.state.accounts["claude-code"].version, "2");
  const body = await (await fetch(`http://127.0.0.1:${app.server.address().port}/api/state`)).text();
  assert.ok(!body.includes("a@example.com"));
});

test("attached files are sized for each free model", async () => {
  const { capacity } = await import("../src/files/prompt.js");
  const cap = (provider, role = "backup") => capacity({ provider, role });
  assert.ok(cap("groq").tokens < 8000 && cap("groq").chars < FREE.groq.maxPrompt && !cap("groq").vision);
  assert.ok(cap("zai").tokens > cap("groq").tokens && !cap("zai").vision);
  assert.ok(cap("gemini").tokens < cap("gemini", "main").tokens);
});
