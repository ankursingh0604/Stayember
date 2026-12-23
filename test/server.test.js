import { test } from "node:test";
import assert from "node:assert/strict";
import { createApp } from "../src/server.js";
import { errorForCode } from "../src/providers/openai.js";
import { connectedStore, fakeProviders, tmpStore } from "./helpers.js";

async function start(script) {
  const store = connectedStore();
  const fake = fakeProviders(script);
  const app = createApp({ store, providers: fake.providers, port: 0, autoStartTasks: false });
  const port = await app.listen(0);
  const base = `http://127.0.0.1:${port}`;
  const post = (p, body, headers = {}) =>
    fetch(base + p, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body) });
  const lines = async (res) => (await res.text()).trim().split("\n").map((l) => JSON.parse(l));
  return { app, store, fake, base, post, lines };
}

test("chat in the app switches to a free model by itself", async (t) => {
  const s = await start({ openai: [{ text: "from chatgpt" }, { error: "limit" }], openrouter: [{ text: "from glm" }] });
  t.after(() => s.app.close());
  let ev = await s.lines(await s.post("/api/chat", { text: "hello" }));
  assert.equal(ev.at(-1).message.content, "from chatgpt");
  ev = await s.lines(await s.post("/api/chat", { conversationId: ev[0].conversationId, text: "more" }));
  assert.equal(ev.find((e) => e.type === "using").label, "GLM 4.5 Air (free)");
  assert.equal(ev.at(-1).message.content, "from glm");
  const state = await (await fetch(`${s.base}/api/state`)).json();
  assert.equal(state.status.onBackup, true);
  assert.equal(state.activity[0].type, "switch");
  assert.equal(JSON.stringify(state).includes('"or"'), false, "keys never leave the server");
  s.store.update((x) => (x.cooldowns.openai = Date.now() - 1));
  assert.equal((await (await fetch(`${s.base}/api/state`)).json()).status.onBackup, false, "the main model's rest is over, so it answers next");
});

test("/v1/chat/completions needs the Stayember key", async (t) => {
  const s = await start({});
  t.after(() => s.app.close());
  const r = await s.post("/v1/chat/completions", { messages: [{ role: "user", content: "x" }] });
  assert.equal(r.status, 401);
});

test("/v1/chat/completions streams, fails over and passes tool calls", async (t) => {
  const s = await start({
    openai: [{ error: "limit" }],
    openrouter: [{ tool: { id: "call_1", name: "read_file", arguments: '{"path":"a"}' } }],
  });
  t.after(() => s.app.close());
  const auth = { Authorization: `Bearer ${s.store.state.proxyKey}` };
  const r = await s.post(
    "/v1/chat/completions",
    { model: "stayember", stream: true, messages: [{ role: "user", content: "x" }], tools: [{ type: "function", function: { name: "read_file" } }] },
    auth,
  );
  assert.equal(r.status, 200);
  assert.equal(decodeURIComponent(r.headers.get("x-stayember-model")), "GLM 4.5 Air (free)");
  const chunks = (await r.text())
    .split("\n\n")
    .filter((l) => l.startsWith("data: ") && !l.includes("[DONE]"))
    .map((l) => JSON.parse(l.slice(6)));
  const toolDelta = chunks.find((c) => c.choices[0].delta.tool_calls);
  assert.deepEqual(toolDelta.choices[0].delta.tool_calls[0], {
    index: 0,
    id: "call_1",
    type: "function",
    function: { name: "read_file", arguments: '{"path":"a"}' },
  });
  assert.equal(chunks.at(-1).choices[0].finish_reason, "tool_calls");
});

test("/v1 non-streaming reply, and 429 with Retry-After when every model is out", async (t) => {
  const s = await start({ openrouter: [{ text: "plain" }, { error: "limit" }, { error: "limit" }] });
  t.after(() => s.app.close());
  const auth = { Authorization: `Bearer ${s.store.state.proxyKey}` };
  let r = await s.post("/v1/chat/completions", { messages: [{ role: "user", content: "x" }] }, auth);
  assert.equal((await r.json()).choices[0].message.content, "plain");
  r = await s.post("/v1/chat/completions", { messages: [{ role: "user", content: "x" }] }, auth);
  assert.equal(r.status, 429);
  assert.ok(Number(r.headers.get("retry-after")) > 0);
});

test("other apps never get the user's ChatGPT or Claude plan", async (t) => {
  const s = await start({ openai: [{ text: "from the plan" }], openrouter: [{ text: "from a free model" }] });
  t.after(() => s.app.close());
  const auth = { Authorization: `Bearer ${s.store.state.proxyKey}` };
  const ask = () => s.post("/v1/chat/completions", { messages: [{ role: "user", content: "x" }] }, auth);
  assert.equal((await (await ask()).json()).choices[0].message.content, "from a free model");
  // The plan wasn't used up, so the screen must not say it is on a backup.
  assert.ok(!s.store.state.onBackup);
  // With nothing but a plan connected, the app is told why.
  s.store.update((st) => delete st.accounts.openrouter);
  const r = await ask();
  assert.equal(r.status, 401);
  assert.match((await r.json()).error.message, /can't use your ChatGPT or Claude plan/);
  // Stayember's own chat still uses the plan.
  const chat = await s.post("/api/chat", { text: "hi" });
  assert.match(await chat.text(), /from the plan/);
});

test("tasks can be created, read and paused through the API", async (t) => {
  const s = await start({});
  t.after(() => s.app.close());
  const r = await s.post("/api/tasks", { goal: "Write a plan" });
  const { task } = await r.json();
  assert.equal(task.status, "queued");
  await s.post(`/api/tasks/${task.id}`, { action: "pause" });
  const got = await (await fetch(`${s.base}/api/tasks/${task.id}`)).json();
  assert.equal(got.status, "paused");
});

test("backups only accept connected accounts and free OpenRouter models, up to 5", async (t) => {
  const s = await start({});
  t.after(() => s.app.close());
  const r = await s.post("/api/backups", {
    backups: [
      { provider: "openrouter", model: "openai/gpt-5" },
      { provider: "gemini", model: "gemini-flash" },
      { provider: "openrouter", model: "a:free" },
      { provider: "openrouter", model: "b:free" },
      ...["c", "d", "e", "f"].map((m) => ({ provider: "openrouter", model: `${m}:free` })),
    ],
  });
  assert.deepEqual((await r.json()).backups.map((b) => b.model), ["a:free", "b:free", "c:free", "d:free", "e:free"]);
  // All of them are really used, also by someone who had only 2 before.
  assert.equal((await s.app.engine.chain()).length, 6);
});

test("Claude's default model and the free online model can be backups, and none is listed twice", async (t) => {
  const s = await start({});
  t.after(() => s.app.close());
  s.app.engine.store.update((st) => Object.assign(st.accounts, { "claude-code": { version: "2.1.357" }, online: { model: "openai", name: "GPT-6 Luna" } }));
  const claude = { provider: "claude-code", model: "", name: "Default model" };
  const r = await s.post("/api/backups", { backups: [claude, claude, { provider: "online", model: "openai" }] });
  assert.deepEqual((await r.json()).backups, [claude, { provider: "online", model: "openai", name: "GPT-6 Luna" }]);
  assert.deepEqual((await s.app.engine.chain()).filter((x) => x.role === "backup").map((x) => x.provider), ["claude-code", "online"]);
});

test("requests from other sites are blocked", async (t) => {
  const s = await start({});
  t.after(() => s.app.close());
  const cross = await s.post("/api/primary", {}, { Origin: "https://evil.example" });
  assert.equal(cross.status, 403);
  const form = await fetch(`${s.base}/api/disconnect`, { method: "POST", body: "provider=openai" });
  assert.equal(form.status, 403);
});

test("store: a missing data.json comes back from the backup kept at the last start", async () => {
  const fs = await import("node:fs");
  const { Store } = await import("../src/store.js");
  const first = tmpStore();
  first.update((s) => (s.accounts["claude-code"] = { connectedAt: 1 }));
  const again = new Store(first.dir); // a normal start keeps data.json.bak
  assert.ok(fs.existsSync(`${again.file}.bak`));
  fs.unlinkSync(again.file);
  const restored = new Store(first.dir);
  assert.deepEqual(restored.state.accounts["claude-code"], { connectedAt: 1 });
});

test("the effort setting is saved, checked and can go back to default", async (t) => {
  const s = await start({});
  t.after(() => s.app.close());
  assert.equal((await (await s.post("/api/settings", { claudeEffort: "high" })).json()).settings.claudeEffort, "high");
  assert.equal((await s.post("/api/settings", { claudeEffort: "turbo" })).status, 400);
  assert.equal(s.store.state.settings.claudeEffort, "high");
  assert.equal((await (await s.post("/api/settings", { claudeEffort: "" })).json()).settings.claudeEffort, "");
});

// The real sign-in code against a stand-in for OpenAI's token endpoint.
async function signInApp(t, replies) {
  const openai = await import("../src/providers/openai.js");
  const store = tmpStore();
  const sent = [];
  const fetchImpl = async (url, init) => {
    sent.push(Object.fromEntries(new URLSearchParams(init.body)));
    return replies.shift()();
  };
  const fake = fakeProviders({}).providers;
  const providers = {
    ...fake,
    openai: {
      ...fake.openai,
      createAuthorization: openai.createAuthorization,
      completeAuthorization: (q, pending, o) => openai.completeAuthorization(q, pending, { ...o, fetchImpl }),
    },
  };
  const app = createApp({ store, providers, port: 0, autoStartTasks: false });
  const base = `http://127.0.0.1:${await app.listen(0)}`;
  t.after(() => app.close());
  const connect = async () => new URL((await (await fetch(`${base}/api/connect/openai`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" })).json()).url);
  // What the browser does when OpenAI sends it back. Returns where Stayember sends it next.
  const comeBack = async (page, extra = {}) => {
    const q = new URLSearchParams({ code: `code${sent.length}`, state: page.searchParams.get("state"), ...extra });
    const r = await fetch(`${base}/auth/callback?${q}`, { redirect: "manual" });
    return new URL(r.headers.get("location"), base);
  };
  return { store, sent, connect, comeBack };
}
const refused = () => Response.json({ error: "invalid_grant" }, { status: 400 });

test("a ChatGPT sign-in refused right after registering is tried once more with the issued id", async (t) => {
  const s = await signInApp(t, [refused, refused]);
  const first = await s.connect();
  assert.equal(first.searchParams.get("client_id"), "dynamic_agent_client");
  const second = await s.comeBack(first, { client_id: "oaiapp_1" });
  assert.equal(second.origin, "https://auth.openai.com");
  assert.equal(second.searchParams.get("client_id"), "oaiapp_1");
  assert.notEqual(second.searchParams.get("state"), first.searchParams.get("state"));
  assert.notEqual(second.searchParams.get("code_challenge"), first.searchParams.get("code_challenge"));
  assert.equal(s.store.state.openaiClientId, "oaiapp_1");

  // Refused again: a readable message, no endless loop, and the next Connect starts clean.
  const end = await s.comeBack(second);
  assert.equal(s.sent.length, 2);
  assert.equal(s.sent[1].client_id, "oaiapp_1");
  assert.equal(end.searchParams.get("signin_error"), "ChatGPT didn't accept the sign-in. It only works with a ChatGPT Plus or Pro plan. If you have one, press Connect to try again.");
  assert.equal((await s.connect()).searchParams.get("client_id"), "dynamic_agent_client");
});

test("a cancelled or refused ChatGPT sign-in says which plans work", async (t) => {
  const s = await signInApp(t, [() => Response.json({ access_token: "a", id_token: "x.y.z", scope: "openid" })]);
  const end = await s.comeBack(await s.connect(), { error: "access_denied" });
  assert.equal(end.searchParams.get("signin_error"), "Sign-in was cancelled. It only works with a ChatGPT Plus or Pro plan.");
  assert.match(errorForCode("subscription_sharing_user_not_eligible", "", 403).message, /needs a Plus or Pro plan/);
});

test("the issued ChatGPT id is kept when the sign-in fails for another reason", async (t) => {
  const s = await signInApp(t, [() => new Response("", { status: 503 })]);
  const end = await s.comeBack(await s.connect(), { client_id: "oaiapp_1" });
  assert.equal(end.searchParams.get("signin_error"), "ChatGPT's sign-in isn't answering right now. Try again in a minute.");
  assert.equal((await s.connect()).searchParams.get("client_id"), "oaiapp_1");
});

test("closing Stayember ends a Claude sign-in nobody finished", async () => {
  let stopped = 0;
  const fake = fakeProviders();
  fake.providers["claude-code"] = { stopLogin: () => stopped++ };
  const app = createApp({ store: tmpStore(), providers: fake.providers, port: 0, autoStartTasks: false });
  await app.listen(0);
  app.close();
  assert.equal(stopped, 1);
});
