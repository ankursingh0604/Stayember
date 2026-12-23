import { test } from "node:test";
import assert from "node:assert/strict";
import * as or from "../src/providers/openrouter.js";
import { createHash } from "node:crypto";
import * as local from "../src/providers/local.js";
import { Engine } from "../src/engine.js";
import { tmpStore, fakeProviders } from "./helpers.js";

const sse = (chunks) =>
  new Response(chunks.map((c) => `data: ${typeof c === "string" ? c : JSON.stringify(c)}\n\n`).join(""), { headers: { "Content-Type": "text/event-stream" } });
const reply = (text) => sse([{ choices: [{ delta: { content: text } }] }, { choices: [{ delta: {}, finish_reason: "stop" }] }, "[DONE]"]);
async function collect(gen) {
  const out = [];
  for await (const x of gen) out.push(x);
  return out;
}

test("one-click connect: PKCE link to OpenRouter, then the code becomes the user's own key", async () => {
  const { url, pending } = or.createAuthorization("http://127.0.0.1:3220/auth/openrouter");
  const u = new URL(url);
  assert.equal(u.origin + u.pathname, "https://openrouter.ai/auth");
  assert.equal(u.searchParams.get("code_challenge_method"), "S256");
  assert.equal(u.searchParams.get("code_challenge"), createHash("sha256").update(pending.verifier).digest("base64url"));
  const cb = new URL(u.searchParams.get("callback_url"));
  assert.equal(cb.origin + cb.pathname, "http://127.0.0.1:3220/auth/openrouter");
  assert.equal(cb.searchParams.get("state"), pending.state);
  let sent;
  const fetchImpl = async (to, init) => ((sent = { to, body: JSON.parse(init.body) }), Response.json({ key: "sk-or-user1" }));
  const acct = await or.completeAuthorization({ code: "abc", state: pending.state }, pending, { fetchImpl });
  assert.equal(acct.key, "sk-or-user1");
  assert.equal(sent.to, "https://openrouter.ai/api/v1/auth/keys");
  assert.deepEqual(sent.body, { code: "abc", code_verifier: pending.verifier, code_challenge_method: "S256" });
  await assert.rejects(or.completeAuthorization({ code: "abc", state: "wrong" }, pending, { fetchImpl }), /expired/);
});

test("a Retry-After header becomes the time to try that model again", async () => {
  const { errorFromResponse } = await import("../src/errors.js");
  const e = await errorFromResponse(new Response("{}", { status: 429, headers: { "Retry-After": "3600" } }), "x");
  assert.equal(e.kind, "limit");
  assert.ok(e.resetsAt > Date.now() + 3500_000);
});

test("local model choice fits the computer's memory and reuses what's installed", () => {
  assert.equal(local.pickModel(16, []).id, "qwen3:4b-instruct");
  assert.equal(local.pickModel(8, []).id, "llama3.2:3b");
  assert.equal(local.pickModel(4, []).id, "llama3.2:1b");
  assert.equal(local.pickModel(16, ["llama3.2:3b"]).id, "llama3.2:3b");
});

test("local setup: Ollama already running, downloads the model with progress", async () => {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    calls.push(url);
    if (url.endsWith("/api/version")) return Response.json({ version: "0.40.17" });
    if (url.endsWith("/api/tags")) return Response.json({ models: [{ name: "qwen3:0.6b" }] });
    if (url.endsWith("/api/pull")) {
      assert.equal(JSON.parse(init.body).model, "qwen3:4b-instruct");
      return new Response(['{"status":"pulling","digest":"a","total":100,"completed":50}', '{"status":"pulling","digest":"a","total":100,"completed":100}', '{"status":"success"}'].join("\n") + "\n");
    }
    throw new Error(`unexpected ${url}`);
  };
  const seen = [];
  const r = await local.setup((st) => seen.push(st), { fetchImpl, totalmem: () => 16 * 2 ** 30 });
  assert.deepEqual(r, { model: "qwen3:4b-instruct", name: "Qwen3 4B" });
  assert.ok(seen.some((s) => s.phase === "downloading" && s.pct === 50));
  assert.ok(seen.some((s) => s.pct === 100));
});

test("local model streams through Ollama's OpenAI-compatible endpoint", async () => {
  let url;
  const out = await collect(local.stream({ model: "llama3.2:3b" }, { messages: [{ role: "user", content: "hi" }] }, { fetchImpl: async (u, init) => ((url = u), assert.equal(JSON.parse(init.body).model, "llama3.2:3b"), reply("yo")) }));
  assert.equal(url, "http://127.0.0.1:11434/v1/chat/completions");
  assert.equal(out[0].text, "yo");
});

test("automatic backups: the user's free OpenRouter models, then the model on this computer", async () => {
  const store = tmpStore();
  store.update((s) => {
    s.accounts.openai = { access_token: "t", expires_at: Date.now() + 3600_000 };
    s.accounts.openrouter = { key: "k", via: "connect" };
    s.accounts.local = { model: "llama3.2:3b", name: "Llama 3.2 3B" };
    s.primary = { provider: "openai", model: "gpt-x" };
  });
  const { providers } = fakeProviders({ openai: [{ error: "limit" }], openrouter: [{ error: "limit" }, { error: "limit" }] });
  providers.local = { stream: async function* () { yield { type: "text", text: "local answer" }; yield { type: "finish", reason: "stop" }; } };
  const engine = new Engine(store, { providers });
  const chain = await engine.chain();
  assert.deepEqual(chain.map((t) => t.provider), ["openai", "openrouter", "openrouter", "openrouter", "local"]);
  const r = await engine.complete({ messages: [{ role: "user", content: "hi" }] });
  assert.equal(r.content, "local answer");
  assert.equal(r.label, "Llama 3.2 3B (on this computer)");
});

test("free models from an in-app confirm: the approval window reports back and closes itself", async (t) => {
  const { createApp } = await import("../src/server.js");
  const { connectedStore } = await import("./helpers.js");
  const fp = fakeProviders();
  const store = connectedStore();
  store.update((s) => delete s.accounts.openrouter);
  const checked = [];
  fp.providers.openrouter.createAuthorization = or.createAuthorization;
  fp.providers.openrouter.completeAuthorization = async (q, pending) => {
    if (!pending) return or.completeAuthorization(q, pending);
    assert.equal(q.state, pending.state);
    return { key: "sk-or-user", via: "connect", connectedAt: 1 };
  };
  fp.providers.openrouter.checkKey = async (a) => checked.push(a.key);
  const app = createApp({ store, providers: fp.providers, port: 0, autoStartTasks: false });
  const port = await app.listen(0);
  t.after(() => app.close());
  const base = `http://127.0.0.1:${port}`;
  const r = await fetch(`${base}/api/connect/openrouter`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ popup: true }) });
  const { url } = await r.json();
  const cb = new URL(new URL(url).searchParams.get("callback_url"));
  cb.searchParams.set("code", "c0de");
  const page = await fetch(`${base}${cb.pathname}${cb.search}`, { redirect: "manual" });
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.match(html, /Free models are connected/);
  assert.match(html, /postMessage\(\{"stayember":"openrouter","ok":true/);
  assert.match(html, /window\.close\(\)/);
  assert.deepEqual(checked, ["sk-or-user"]);
  assert.equal(store.state.accounts.openrouter.key, "sk-or-user");

  // A reused link says so in the same small window and does not connect anything new.
  const again = await fetch(`${base}${cb.pathname}${cb.search}`, { redirect: "manual" });
  assert.equal(again.status, 200);
  assert.match(await again.text(), /expired or was already used/);
  assert.equal(checked.length, 1);
});

// ---------------------------------------------------------------- free online model (no account)
import * as online from "../src/providers/online.js";

test("free online model: keyless request, long chats trimmed to fit, limit read from Retry-After", async () => {
  online._resetTurns();
  let sent;
  const fetchImpl = async (url, init) => {
    sent = { url, headers: init.headers, body: JSON.parse(init.body) };
    return reply("hello");
  };
  const long = "x".repeat(9000);
  const messages = [
    { role: "user", content: `old ${long}` },
    { role: "assistant", content: "old answer" },
    { role: "user", content: `new ${long}` },
  ];
  const evs = await collect(online.stream({}, { messages, model: "whatever" }, { fetchImpl, turn: { gap: 0 } }));
  assert.equal(evs.map((e) => e.text || "").join(""), "hello");
  assert.equal(sent.url, "https://text.pollinations.ai/openai");
  assert.equal(sent.headers.Authorization, undefined);
  assert.equal(sent.body.model, "openai");
  assert.equal(sent.body.stream, true);
  assert.equal(sent.body.private, undefined); // this field breaks Pollinations' model lookup
  assert.equal(sent.body.messages.length, 1); // the old turn was dropped to fit
  assert.ok(sent.body.messages[0].content.startsWith("new "));

  const huge = online.fitPrompt([{ role: "user", content: `START ${"y".repeat(40_000)} END: do step 3` }]);
  assert.ok(huge[0].content.length <= online.MAX_PROMPT);
  assert.ok(huge[0].content.startsWith("START") && huge[0].content.endsWith("END: do step 3"));
  assert.match(huge[0].content, /left out to fit the free model/);

  const limited = async () => new Response(JSON.stringify({ error: { code: "FREE_LIMIT", message: "Free limit reached" } }), { status: 402, headers: { "Retry-After": "40" } });
  await assert.rejects(collect(online.stream({}, { messages }, { fetchImpl: limited, turn: { gap: 0 } })), (e) => e.kind === "limit" && e.resetsAt > Date.now() + 30_000);
});

test("free online model: requests from this computer wait for the 45-second gap", async () => {
  online._resetTurns();
  let t = 1_000_000;
  const waits = [];
  const turn = { gap: 45_000, now: () => t, wait: async (ms) => (waits.push(ms), (t += ms)) };
  const fetchImpl = async () => reply("ok");
  await collect(online.stream({}, { messages: [{ role: "user", content: "a" }] }, { fetchImpl, turn }));
  t += 5_000;
  await collect(online.stream({}, { messages: [{ role: "user", content: "b" }] }, { fetchImpl, turn }));
  assert.deepEqual(waits, [40_000]);
  online._resetTurns();
});

test("free online model: one Confirm turns it on; it backs up the main model before the local one", async (t) => {
  const { createApp } = await import("../src/server.js");
  const { connectedStore } = await import("./helpers.js");
  const fp = fakeProviders();
  fp.providers.online = { ...fp.providers.gemini, check: async () => ({ model: "openai", name: "GPT-6 Luna" }) };
  fp.providers.local = fp.providers.anthropic;
  const store = connectedStore();
  store.update((s) => {
    delete s.accounts.openrouter;
    s.accounts.local = { model: "llama3.2:3b", name: "Llama 3.2" };
  });
  const app = createApp({ store, providers: fp.providers, port: 0, autoStartTasks: false });
  const port = await app.listen(0);
  t.after(() => app.close());
  const post = (p, b) => fetch(`http://127.0.0.1:${port}${p}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(b) });
  assert.deepEqual((await app.engine.chain()).map((x) => x.provider), ["openai", "local"]);
  const st = await (await post("/api/free/online/connect", {})).json();
  assert.equal(st.accounts.online.connected, true);
  const chain = await (await fetch(`http://127.0.0.1:${port}/api/chain`)).json();
  assert.deepEqual(chain.chain.map((x) => x.label), ["ChatGPT · gpt-x", "GPT-6 Luna (free online)", "Llama 3.2 (on this computer)"]);
  assert.equal((await post("/api/primary", { provider: "online", model: "something-else" })).status, 400); // only its own model
});

test("free online model: Turn on asks one real question; a fault on the service's side says so plainly", async () => {
  online._resetTurns();
  const ok = await online.check({ fetchImpl: async () => reply("OK"), turn: { gap: 0 } });
  assert.equal(ok.name, "GPT-6 Luna");
  const broken = async () => new Response(JSON.stringify({ success: false, error: { message: 'Invalid model or alias: "openai/gpt-6-luna:classic".', code: "BAD_REQUEST" } }), { status: 400 });
  await assert.rejects(online.check({ fetchImpl: broken, turn: { gap: 0 } }), /isn't working right now/);
  await assert.rejects(collect(online.stream({}, { messages: [{ role: "user", content: "hi" }] }, { fetchImpl: broken, turn: { gap: 0 } })), (e) => e.kind === "transient");
  const busy = async () => new Response("{}", { status: 402, headers: { "Retry-After": "30" } });
  assert.equal((await online.check({ fetchImpl: busy, turn: { gap: 0 } })).model, "openai");
  online._resetTurns();
});
