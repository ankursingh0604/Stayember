import { test } from "node:test";
import assert from "node:assert/strict";
import { createApp } from "../src/server.js";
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

test("backups only accept connected accounts and free OpenRouter models, max 2", async (t) => {
  const s = await start({});
  t.after(() => s.app.close());
  const r = await s.post("/api/backups", {
    backups: [
      { provider: "openrouter", model: "openai/gpt-5" },
      { provider: "gemini", model: "gemini-flash" },
      { provider: "openrouter", model: "a:free" },
      { provider: "openrouter", model: "b:free" },
      { provider: "openrouter", model: "c:free" },
    ],
  });
  assert.deepEqual((await r.json()).backups.map((b) => b.model), ["a:free", "b:free"]);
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
