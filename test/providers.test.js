import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import Anthropic from "@anthropic-ai/sdk";
import * as openai from "../src/providers/openai.js";
import * as openrouter from "../src/providers/openrouter.js";
import * as anthropic from "../src/providers/anthropic.js";
import { streamChatCompletions } from "../src/providers/chatcompletions.js";

const sse = (events) =>
  new Response(events.map((e) => (typeof e === "string" ? e : `data: ${JSON.stringify(e)}\n\n`)).join(""), {
    headers: { "Content-Type": "text/event-stream" },
  });

async function collect(gen) {
  const out = [];
  for await (const x of gen) out.push(x);
  return out;
}

// ---------------------------------------------------------------- Sign in with ChatGPT
test("authorize URL has the documented first-time parameters", () => {
  const { url, pending } = openai.createAuthorization({
    hostId: "urn:uuid:1234",
    redirectUri: "http://127.0.0.1:3220/auth/callback",
  });
  const u = new URL(url);
  assert.equal(u.origin + u.pathname, "https://auth.openai.com/api/accounts/authorize");
  const q = u.searchParams;
  assert.equal(q.get("client_id"), "dynamic_agent_client");
  assert.equal(q.get("agent_name_hint"), "Stayember");
  assert.equal(q.get("ext_agent_host_id"), "urn:uuid:1234");
  assert.equal(q.get("scope"), "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct");
  assert.equal(q.get("resource"), "https://api.openai.com/v1");
  assert.equal(q.get("code_challenge_method"), "S256");
  const expected = crypto.createHash("sha256").update(pending.verifier).digest("base64url");
  assert.equal(q.get("code_challenge"), expected);
  assert.equal(q.get("state"), pending.state);
});

test("reauthorization reuses the saved client id and skips the name hint", () => {
  const { url } = openai.createAuthorization({ hostId: "h", redirectUri: "r", savedClientId: "client_9" });
  const q = new URL(url).searchParams;
  assert.equal(q.get("client_id"), "client_9");
  assert.equal(q.get("agent_name_hint"), null);
});

function signedIdToken(claims) {
  const { privateKey, publicKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
  const jwk = { ...publicKey.export({ format: "jwk" }), kid: "k1" };
  const enc = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const input = `${enc({ alg: "RS256", kid: "k1" })}.${enc(claims)}`;
  const sig = crypto.sign("RSA-SHA256", Buffer.from(input), privateKey).toString("base64url");
  return { token: `${input}.${sig}`, keys: [jwk] };
}

test("callback exchanges the code and checks the ID token", async () => {
  const { pending } = openai.createAuthorization({ hostId: "h", redirectUri: "http://127.0.0.1:1/auth/callback" });
  const { token, keys } = signedIdToken({
    iss: "https://auth.openai.com",
    aud: "client_new",
    sub: "user-1",
    email: "a@example.com",
    nonce: pending.nonce,
    exp: Math.floor(Date.now() / 1000) + 600,
  });
  let sent;
  const fetchImpl = async (url, init) => {
    sent = { url, body: Object.fromEntries(new URLSearchParams(init.body)) };
    return Response.json({
      access_token: "at",
      refresh_token: "rt",
      id_token: token,
      token_type: "Bearer",
      expires_in: 3600,
      scope: "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct",
    });
  };
  const rec = await openai.completeAuthorization(
    { code: "c", state: pending.state, client_id: "client_new" },
    pending,
    { hostId: "h", fetchImpl, keys },
  );
  assert.equal(sent.url, "https://auth.openai.com/api/accounts/oauth/token");
  assert.equal(sent.body.grant_type, "authorization_code");
  assert.equal(sent.body.client_id, "client_new");
  assert.equal(sent.body.code_verifier, pending.verifier);
  assert.equal(sent.body.resource, "https://api.openai.com/v1");
  assert.equal(rec.email, "a@example.com");
  assert.equal(rec.client_id, "client_new");
  assert.equal(rec.refresh_token, "rt");
});

test("callback rejects a wrong nonce, wrong state and missing plan scope", async () => {
  const { pending } = openai.createAuthorization({ hostId: "h", redirectUri: "r" });
  const claims = { iss: "https://auth.openai.com", aud: "c1", sub: "s", exp: Math.floor(Date.now() / 1000) + 600 };
  const bad = signedIdToken({ ...claims, nonce: "other" });
  const reply = (id, scope = "openid chatgpt.tokens.use.direct") => async () =>
    Response.json({ access_token: "a", id_token: id, expires_in: 3600, scope });
  await assert.rejects(
    openai.completeAuthorization({ code: "c", state: pending.state, client_id: "c1" }, pending, { fetchImpl: reply(bad.token), keys: bad.keys }),
    (e) => /nonce/.test(e.cause) && /Press Connect/.test(e.message),
  );
  await assert.rejects(openai.completeAuthorization({ code: "c", state: "nope" }, pending), /expired or was already used/);
  const good = signedIdToken({ ...claims, nonce: pending.nonce });
  await assert.rejects(
    openai.completeAuthorization({ code: "c", state: pending.state, client_id: "c1" }, pending, {
      fetchImpl: reply(good.token, "openid"),
      keys: good.keys,
    }),
    /Use your ChatGPT plan/,
  );
});

test("Responses stream yields text and needs response.completed", async () => {
  let body;
  const fetchImpl = async (url, init) => {
    body = JSON.parse(init.body);
    return sse([
      { type: "response.output_text.delta", delta: "Hi " },
      { type: "response.output_text.delta", delta: "there" },
      { type: "response.completed", response: {} },
    ]);
  };
  const out = await collect(
    openai.stream({ access_token: "t" }, { model: "m", messages: [{ role: "system", content: "be brief" }, { role: "user", content: "x" }] }, { fetchImpl }),
  );
  assert.deepEqual(out, [{ type: "text", text: "Hi " }, { type: "text", text: "there" }, { type: "finish", reason: "stop" }]);
  assert.equal(body.instructions, "be brief");
  assert.equal(body.store, false);
  assert.equal(body.stream, true);
  assert.deepEqual(body.input, [{ role: "user", content: "x" }]);

  const cut = async () => sse([{ type: "response.output_text.delta", delta: "a" }]);
  await assert.rejects(collect(openai.stream({ access_token: "t" }, { model: "m", messages: [] }, { fetchImpl: cut })), (e) => e.kind === "transient");
});

test("ChatGPT usage limit during the stream is a 'limit' error", async () => {
  const fetchImpl = async () =>
    sse([
      { type: "response.output_text.delta", delta: "a" },
      { type: "response.failed", response: { error: { code: "subscription_sharing_usage_limit_exceeded", message: "x" } } },
    ]);
  await assert.rejects(collect(openai.stream({ access_token: "t" }, { model: "m", messages: [] }, { fetchImpl })), (e) => e.kind === "limit");
});

test("ChatGPT usage limit before the stream (HTTP 429) is a 'limit' error", async () => {
  const fetchImpl = async () =>
    Response.json({ error: { code: "subscription_sharing_usage_limit_exceeded", message: "x" } }, { status: 429 });
  await assert.rejects(collect(openai.stream({ access_token: "t" }, { model: "m", messages: [] }, { fetchImpl })), (e) => e.kind === "limit");
});

test("expired ChatGPT token is refreshed; a dead refresh token asks to sign in again", async () => {
  const acct = { client_id: "c1", refresh_token: "r1", access_token: "old", expires_at: Date.now() - 1 };
  let saved;
  const ok = async (url, init) => {
    const f = Object.fromEntries(new URLSearchParams(init.body));
    assert.equal(f.grant_type, "refresh_token");
    assert.equal(f.client_id, "c1");
    return Response.json({ access_token: "new", refresh_token: "r2", expires_in: 3600, scope: "a b" });
  };
  const next = await openai.freshAccount(acct, { fetchImpl: ok, save: (a) => (saved = a) });
  assert.equal(next.access_token, "new");
  assert.equal(next.refresh_token, "r2");
  assert.equal(saved, next);

  const dead = async () => Response.json({ error: { code: "refresh_token_expired", message: "x" } }, { status: 400 });
  await assert.rejects(openai.freshAccount(acct, { fetchImpl: dead }), (e) => e.kind === "auth");
});

// ---------------------------------------------------------------- free models
test("only :free text models are offered, GLM and DeepSeek first", () => {
  const models = openrouter.pickFreeModels([
    { id: "meta-llama/llama-3.3-70b-instruct:free", name: "Llama 3.3 70B (free)" },
    { id: "openai/gpt-5", name: "Paid" },
    { id: "deepseek/deepseek-chat-v3:free", name: "DeepSeek V3 (free)" },
    { id: "z-ai/glm-4.5-air:free", name: "GLM 4.5 Air (free)" },
    { id: "x/image:free", name: "Img", architecture: { output_modalities: ["image"] } },
  ]);
  assert.deepEqual(models.map((m) => m.id), [
    "z-ai/glm-4.5-air:free",
    "deepseek/deepseek-chat-v3:free",
    "meta-llama/llama-3.3-70b-instruct:free",
  ]);
  assert.equal(models[0].name, "GLM 4.5 Air");
});

test("paid OpenRouter models are refused", async () => {
  await assert.rejects(collect(openrouter.stream({ key: "k" }, { model: "openai/gpt-5", messages: [] })), /free models/);
});

test("chat-completions stream: text, 429 and in-stream errors", async () => {
  const ok = async () => sse([{ choices: [{ delta: { content: "a" } }] }, { choices: [{ delta: { content: "b" }, finish_reason: "stop" }] }, "data: [DONE]\n\n"]);
  assert.deepEqual(await collect(streamChatCompletions({ url: "u", key: "k", provider: "gemini", model: "m", messages: [] }, { fetchImpl: ok })), [
    { type: "text", text: "a" },
    { type: "text", text: "b" },
    { type: "finish", reason: "stop" },
  ]);

  const limited = async () => Response.json([{ error: { code: 429, message: "quota", status: "RESOURCE_EXHAUSTED" } }], { status: 429 });
  await assert.rejects(collect(streamChatCompletions({ url: "u", key: "k", provider: "gemini", model: "m", messages: [] }, { fetchImpl: limited })), (e) => e.kind === "limit");

  const inStream = async () => sse([{ error: { code: 429, message: "Rate limit exceeded: free-models-per-day" } }]);
  await assert.rejects(collect(streamChatCompletions({ url: "u", key: "k", provider: "openrouter", model: "m", messages: [] }, { fetchImpl: inStream })), (e) => e.kind === "limit");
});

// ---------------------------------------------------------------- Claude
test("Anthropic SDK errors map to the right kinds", () => {
  const headers = new Headers();
  const kinds = [
    [new Anthropic.RateLimitError(429, { error: { type: "rate_limit_error" } }, "rate", headers), "limit"],
    [new Anthropic.PaymentRequiredError(402, {}, "pay", headers), "limit"],
    [new Anthropic.BadRequestError(400, { type: "error", error: { type: "invalid_request_error", message: "Your credit balance is too low to access the Anthropic API." } }, undefined, headers), "limit"],
    [new Anthropic.BadRequestError(400, {}, "bad field", headers), "rejected"],
    [new Anthropic.AuthenticationError(401, {}, "bad key", headers), "auth"],
    [new Anthropic.InternalServerError(500, {}, "boom", headers), "transient"],
  ];
  for (const [err, kind] of kinds) assert.equal(anthropic.toProviderError(err).kind, kind, err.message);
});

test("Claude streaming uses the SDK and the default refusal fallback on Opus 5.5", async () => {
  let used;
  const fakeStream = (params) => {
    used = params;
    return {
      async *[Symbol.asyncIterator]() {
        yield { type: "content_block_delta", delta: { type: "text_delta", text: "hey" } };
      },
      finalMessage: async () => ({ stop_reason: "end_turn" }),
    };
  };
  const makeClient = () => ({ beta: { messages: { stream: fakeStream } }, messages: { stream: fakeStream } });
  const out = await collect(
    anthropic.stream({ key: "k" }, { model: "claude-opus-5-5", messages: [{ role: "user", content: "x" }] }, { makeClient }),
  );
  assert.deepEqual(out, [{ type: "text", text: "hey" }, { type: "finish", reason: "stop" }]);
  assert.equal(used.fallbacks, "default");
  assert.deepEqual(used.betas, ["server-side-fallback-2026-07-01"]);
});

// ---------------------------------------------------------------- tool calls across formats
const TOOLS = [{ type: "function", function: { name: "read_file", description: "Read a file", parameters: { type: "object", properties: { path: { type: "string" } } } } }];
const HISTORY = [
  { role: "system", content: "sys" },
  { role: "user", content: "open a" },
  { role: "assistant", content: null, tool_calls: [{ id: "call_1", type: "function", function: { name: "read_file", arguments: '{"path":"a"}' } }] },
  { role: "tool", tool_call_id: "call_1", content: "file text" },
];

test("tool history converts to the Responses API shape", () => {
  const r = openai.toResponsesRequest(HISTORY, TOOLS, "auto");
  assert.equal(r.instructions, "sys");
  assert.deepEqual(r.input, [
    { role: "user", content: "open a" },
    { type: "function_call", call_id: "call_1", name: "read_file", arguments: '{"path":"a"}' },
    { type: "function_call_output", call_id: "call_1", output: "file text" },
  ]);
  assert.deepEqual(r.tools[0], { type: "function", name: "read_file", description: "Read a file", parameters: TOOLS[0].function.parameters });
  assert.equal(r.tool_choice, "auto");
});

test("ChatGPT function-call stream becomes tool events", async () => {
  const fetchImpl = async () =>
    sse([
      { type: "response.output_item.added", output_index: 0, item: { type: "function_call", call_id: "c9", name: "read_file", arguments: "" } },
      { type: "response.function_call_arguments.delta", output_index: 0, delta: '{"path":' },
      { type: "response.function_call_arguments.delta", output_index: 0, delta: '"b"}' },
      { type: "response.completed", response: {} },
    ]);
  const out = await collect(openai.stream({ access_token: "t" }, { model: "m", messages: HISTORY, tools: TOOLS }, { fetchImpl }));
  assert.deepEqual(out, [
    { type: "tool", index: 0, id: "c9", name: "read_file", arguments: "" },
    { type: "tool", index: 0, arguments: '{"path":' },
    { type: "tool", index: 0, arguments: '"b"}' },
    { type: "finish", reason: "tool_calls" },
  ]);
});

test("tool history converts to the Claude Messages shape", () => {
  const r = anthropic.toMessagesRequest(HISTORY, TOOLS, "required");
  assert.equal(r.system, "sys");
  assert.deepEqual(r.messages, [
    { role: "user", content: [{ type: "text", text: "open a" }] },
    { role: "assistant", content: [{ type: "tool_use", id: "call_1", name: "read_file", input: { path: "a" } }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "call_1", content: "file text" }] },
  ]);
  assert.equal(r.tools[0].input_schema, TOOLS[0].function.parameters);
  assert.equal(r.tool_choice, undefined, "forced tool choice is not sent");
});

test("Claude tool_use stream becomes tool events", async () => {
  const fakeStream = () => ({
    async *[Symbol.asyncIterator]() {
      yield { type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "tu1", name: "read_file" } };
      yield { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: '{"path":"c"}' } };
    },
    finalMessage: async () => ({ stop_reason: "tool_use" }),
  });
  const makeClient = () => ({ beta: { messages: { stream: fakeStream } }, messages: { stream: fakeStream } });
  const out = await collect(anthropic.stream({ key: "k" }, { model: "claude-haiku-5-5", messages: HISTORY, tools: TOOLS }, { makeClient }));
  assert.deepEqual(out, [
    { type: "tool", index: 0, id: "tu1", name: "read_file", arguments: "" },
    { type: "tool", index: 0, arguments: '{"path":"c"}' },
    { type: "finish", reason: "tool_calls" },
  ]);
});

test("chat-completions tool call deltas pass through", async () => {
  const fetchImpl = async () =>
    sse([
      { choices: [{ delta: { tool_calls: [{ index: 0, id: "x1", function: { name: "read_file", arguments: "" } }] } }] },
      { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: "{}" } }] }, finish_reason: "tool_calls" }] },
    ]);
  const out = await collect(streamChatCompletions({ url: "u", key: "k", provider: "openrouter", model: "m:free", messages: HISTORY, tools: TOOLS }, { fetchImpl }));
  assert.equal(out.at(-1).reason, "tool_calls");
  assert.equal(out[0].name, "read_file");
});

test("a refused ChatGPT refresh asks for a new sign-in instead of showing raw JSON", async () => {
  const fetchImpl = async () => Response.json({ error: "invalid_grant" }, { status: 400 });
  await assert.rejects(
    openai.freshAccount({ client_id: "c", refresh_token: "r", expires_at: 0 }, { fetchImpl }),
    (e) => e.kind === "auth" && e.message === "Your ChatGPT sign-in has ended. Sign in again.",
  );
});

test("Gemini's model list holds only chat models, with the billed ones last and marked", async () => {
  const { listModels } = await import("../src/providers/gemini.js");
  const ids = ["gemini-4-neon", "gemini-3.5-transcribe", "gemini-nano-banana-3", "gemini-robotics-er-2-preview", "gemini-3.5-flash-lite", "gemini-embedding-2", "gemma-4-31b-it"];
  const fetchImpl = async () => new Response(JSON.stringify({ data: ids.map((id) => ({ id: `models/${id}` })) }));
  assert.deepEqual(await listModels({ key: "k" }, { fetchImpl }), [
    { id: "gemini-3.5-flash-lite", name: "gemini-3.5-flash-lite" },
    { id: "gemma-4-31b-it", name: "gemma-4-31b-it" },
    { id: "gemini-4-neon", name: "gemini-4-neon", billed: true },
  ]);
});

// Each service's own way of saying "out of usage" or "broken" once a reply has started.
test("errors inside a started reply get the right kind and plain words", async () => {
  const cases = [
    ["gemini", { code: 429, message: "You exceeded your current quota. Please retry in 34.07s.", status: "RESOURCE_EXHAUSTED" }, "limit", /^Gemini's usage limit/, 34],
    ["zai", { code: "1308", message: "Usage limit reached for 5 hour" }, "limit", /^Usage limit reached/],
    ["zai", { code: "1113", message: "Insufficient balance" }, "limit", /^Insufficient/],
    ["zai", { code: "1302", message: "Too many requests" }, "transient", /^Too many/],
    ["groq", { type: "tokens", code: "rate_limit_exceeded", status_code: 429, message: "Rate limit reached in organization `org_1`. Please try again in 10m48.5s." }, "limit", /^Groq's usage limit for this model is reached for now\.$/, 648.5],
    ["groq", { type: "internal_server_error", message: "Internal Server Error" }, "transient", /Internal/],
    ["openrouter", { code: 429, message: "Rate limit exceeded", metadata: { error_type: "rate_limit_exceeded" } }, "limit", /Rate limit/],
    ["openrouter", { code: 502, message: "Provider disconnected" }, "transient", /Provider/],
    ["online", { code: 402, message: "Free usage limit reached" }, "limit", /Free usage/],
    ["openrouter", { code: 400, message: "Bad field" }, "rejected", /Bad field/],
    ["online", { message: "" }, "other", /stopped before the reply was finished/],
  ];
  for (const [provider, error, kind, words, wait] of cases) {
    const fetchImpl = async () => sse([{ choices: [{ delta: { content: "Half" } }] }, { error }]);
    await assert.rejects(collect(streamChatCompletions({ url: "u", provider, model: "m", messages: [] }, { fetchImpl })), (e) => {
      assert.equal(e.kind, kind, `${provider} ${error.code || error.type}`);
      assert.match(e.message, words);
      if (wait) assert.ok(Math.abs(e.resetsAt - Date.now() - wait * 1000) < 2000, `${provider} waits ${wait} s`);
      return true;
    });
  }
  for (const [code, kind] of [["subscription_sharing_usage_limit_exceeded", "limit"], ["rate_limit_exceeded", "limit"], ["server_error", "transient"]]) {
    const fetchImpl = async () => sse([{ type: "response.output_text.delta", delta: "Half" }, { type: "response.failed", response: { error: { code, message: "x" } } }]);
    await assert.rejects(collect(openai.stream({ access_token: "t" }, { model: "m", messages: [] }, { fetchImpl })), (e) => e.kind === kind);
  }
});

test("Claude API: limits in the middle of a reply, a spending limit, and no waiting before the next model", async () => {
  const kind = (e) => anthropic.toProviderError(e).kind;
  const mid = (type, message = "x") => new Anthropic.APIError(undefined, { type: "error", error: { type, message } }, undefined, new Headers(), type);
  assert.equal(kind(mid("rate_limit_error")), "limit");
  assert.equal(kind(mid("overloaded_error")), "transient");
  assert.equal(kind(mid("api_error")), "transient");
  assert.doesNotMatch(anthropic.toProviderError(mid("something_new", "Plain words")).message, /[({]/);
  assert.equal(kind(new Anthropic.BadRequestError(400, { error: { type: "invalid_request_error", message: "You have reached your specified API usage limits." } }, undefined, new Headers())), "limit");
  const limited = anthropic.toProviderError(new Anthropic.RateLimitError(429, {}, "rate", new Headers({ "retry-after": "40" })));
  assert.ok(Math.abs(limited.resetsAt - Date.now() - 40_000) < 2000);
  const was = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => (calls++, Response.json({ type: "error", error: { type: "rate_limit_error", message: "x" } }, { status: 429, headers: { "retry-after": "30" } }));
  try {
    await assert.rejects(collect(anthropic.stream({ key: "takeover-test" }, { model: "claude-haiku-5-5", messages: [{ role: "user", content: "hi" }] })), (e) => e.kind === "limit");
  } finally {
    globalThis.fetch = was;
  }
  assert.equal(calls, 1, "a second try would keep the user waiting for up to a minute");
});
