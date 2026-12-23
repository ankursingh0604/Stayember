// Free backups: which come first, and what a limit or a missing model means for the others.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as openrouter from "../src/providers/openrouter.js";
import { errorFromResponse, errorInReply } from "../src/errors.js";
import { Engine } from "../src/engine.js";
import { nextUtcDay } from "../src/usage.js";
import { connectedStore, fakeProviders } from "./helpers.js";

const arena = (elo) => ({ design_arena: [{ arena: "agents", category: "pdf", elo: 9999 }, { arena: "models", category: "codecategories", elo }] });
const LIST = [
  { id: "tiny/new:free", name: "New", context_length: 9 },
  { id: "~z-ai/glm-latest:free", name: "GLM Latest" },
  { id: "scaledown/toolcall:free", name: "Toolcall" },
  { id: "google/gemma-4-31b-it:free", name: "Gemma" },
  { id: "recursive/flint-v1.1:free", name: "Flint" },
  { id: "nvidia/nemotron-3-ultra-550b-a55b:free", name: "Ultra", benchmarks: arena(1183) },
  { id: "nvidia/nemotron-3.5-super-vl:free", name: "Super", benchmarks: arena(1187) },
  { id: "z-ai/glm-5.3:free", name: "GLM", benchmarks: arena(1338), expiration_date: "2999-01-07" },
  { id: "someone/strong:free", name: "Strong", benchmarks: arena(1400) },
  { id: "old/gone:free", name: "Gone", expiration_date: "2020-01-01" },
];
const IN_ORDER = ["someone/strong", "z-ai/glm-5.3", "nvidia/nemotron-3.5-super-vl", "nvidia/nemotron-3-ultra-550b-a55b", "recursive/flint-v1.1", "google/gemma-4-31b-it", "tiny/new"];

test("measured scores decide the order, other names are put in between, and ended ones are left out", () => {
  const ids = openrouter.pickFreeModels(LIST).map((m) => m.id.replace(":free", ""));
  assert.deepEqual(ids.slice(0, 7), IN_ORDER);
  assert.deepEqual(ids.slice(7).sort(), ["scaledown/toolcall", "~z-ai/glm-latest"], "never picked automatically");
  assert.equal(openrouter.pickFreeModels(LIST).find((m) => m.name === "GLM").until, "2999-01-07");
});

test("a model that mostly fails right now goes behind the others, and an unknown state changes nothing", async () => {
  const asked = [];
  const fetchImpl = async (url) => {
    const id = /models\/(.+)\/endpoints/.exec(url)?.[1];
    if (!id) return Response.json({ data: LIST });
    asked.push(id);
    if (id.startsWith("someone/")) return Response.json({ data: { endpoints: [{ uptime_last_30m: 12 }, { uptime_last_30m: null }] } });
    if (id.startsWith("z-ai/")) return Response.json({ data: { endpoints: [{ uptime_last_30m: 3 }, { uptime_last_30m: 97 }] } });
    if (id.startsWith("nvidia/")) return Response.json({ data: { endpoints: [{ uptime_last_30m: null }] } });
    throw new Error("no answer");
  };
  const models = await openrouter.loadFreeModels(fetchImpl);
  const [strong, ...rest] = IN_ORDER;
  assert.deepEqual(models.slice(0, 7).map((m) => m.id.replace(":free", "")), [...rest, strong]);
  assert.equal(models[6].down, true);
  assert.ok(!asked.some((id) => /toolcall|~/.test(id)));
});

const answer = (body, headers = {}, status = 429) => errorFromResponse(new Response(JSON.stringify({ error: body }), { status, headers }), "openrouter");

test("OpenRouter's own limits are told apart from one busy model", async () => {
  const reset = Date.now() + 5 * 3600_000;
  const day = await answer({ code: 429, message: "Rate limit exceeded: free-models-per-day. Add 10 credits to unlock 1000 free model requests per day", metadata: { headers: { "X-RateLimit-Limit": "50", "X-RateLimit-Remaining": "0", "X-RateLimit-Reset": String(reset) } } });
  assert.deepEqual([day.kind, day.wholeAccount, day.resetsAt], ["limit", true, reset]);
  assert.match(day.message, /Today's free requests on OpenRouter are used up/);
  // The same with the documented HTTP headers, in seconds.
  const seconds = Math.floor(reset / 1000);
  const plain = await answer({ code: 429, message: "Rate limit exceeded" }, { "X-RateLimit-Limit": "20", "X-RateLimit-Reset": String(seconds), "Retry-After": "7" });
  assert.deepEqual([plain.kind, plain.wholeAccount, plain.resetsAt], ["limit", true, seconds * 1000]);
  // Without a usable reset time: midnight UTC for the day, a minute for the minute.
  assert.equal((await answer({ message: "Rate limit exceeded: free-models-per-day" })).resetsAt, nextUtcDay(Date.now()));
  const minute = await answer({ message: "Rate limit exceeded: free-models-per-min.", metadata: { headers: { "X-RateLimit-Reset": "12" } } });
  assert.ok(minute.resetsAt - Date.now() <= 60_000 && minute.wholeAccount);
  const busy = await answer({ code: 429, message: "Provider returned error", metadata: { error_type: "rate_limit_exceeded", provider_code: "rate_limited" } });
  assert.deepEqual([busy.kind, busy.wholeAccount], ["transient", undefined]);
  // Not clear which: only this model rests, as before.
  const unclear = await answer({ code: 429, message: "Rate limit exceeded", metadata: { error_type: "rate_limit_exceeded" } });
  assert.deepEqual([unclear.kind, unclear.wholeAccount], ["limit", undefined]);
  assert.equal(errorInReply({ code: 429, message: "Rate limit exceeded: free-models-per-day" }, "openrouter").wholeAccount, true);
});

const ask = { messages: [{ role: "user", content: "hi" }] };
async function withError(err) {
  const store = connectedStore();
  store.update((s) => (s.accounts.groq = { key: "q", free: true, models: [{ id: "openai/gpt-oss-120b", name: "GPT-OSS" }] }));
  const fake = fakeProviders({ openai: [{ error: "limit" }] });
  const calls = [];
  fake.providers.openrouter.stream = async function* (a, req) { calls.push(req.model); if (calls.length === 1) throw err; yield { type: "text", text: "from OpenRouter" }; };
  fake.providers.groq = { async *stream() { yield { type: "text", text: "from Groq" }; } };
  const engine = new Engine(store, { providers: fake.providers });
  const r = await engine.complete(ask);
  return { store, calls, r, engine };
}

test("when the day's free requests are gone, the next service is used at once instead of the other models there", async () => {
  const err = await answer({ message: "Rate limit exceeded: free-models-per-day" });
  const { store, calls, r } = await withError(err);
  assert.equal(calls.length, 1);
  assert.equal(r.content, "from Groq");
  const rest = Object.entries(store.state.cooldowns).filter(([k]) => k.startsWith("openrouter:"));
  assert.equal(rest.length, 3);
  assert.ok(rest.every(([, until]) => until === err.resetsAt));
});

test("when one free model is busy, the next one on the same service answers", async () => {
  const { store, calls, r } = await withError(await answer({ message: "Provider returned error", metadata: { provider_code: "429" } }));
  assert.equal(calls.length, 2);
  assert.equal(r.content, "from OpenRouter");
  assert.ok(store.state.cooldowns["openrouter:z-ai/glm-4.5-air:free"] - Date.now() <= 2 * 60_000);
});

test("a model that is no longer free rests for hours and says so, and other 'not found' answers don't", async (t) => {
  const real = globalThis.fetch;
  t.after(() => (globalThis.fetch = real));
  await openrouter.loadFreeModels(async (url) => Response.json(/endpoints$/.test(url) ? {} : { data: LIST }));
  const run = async (model) => { for await (const _ of openrouter.stream({ key: "k" }, { model, messages: [] }, { fetchImpl: async () => Response.json({ error: { code: 404, message: "No endpoints found" } }, { status: 404 }) })); };
  const gone = await run("old/gone:free").catch((e) => e);
  assert.equal(gone.kind, "gone");
  assert.equal((await run("z-ai/glm-5.3:free").catch((e) => e)).kind, "rejected");
  const { store, r } = await withError(gone);
  assert.equal(r.content, "from OpenRouter");
  assert.ok(store.state.cooldowns["openrouter:z-ai/glm-4.5-air:free"] - Date.now() > 11 * 3600_000);
  assert.match(store.state.activity.map((a) => a.text).join("\n"), /no longer free on OpenRouter/);
});
