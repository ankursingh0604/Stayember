// New chats get a short topic name, without slowing a reply or spending a paid key.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createApp } from "../src/server.js";
import { cleanName, plainName } from "../src/names.js";
import { connectedStore, fakeProviders, isNaming, sleep } from "./helpers.js";

// `name` answers the naming request: a text, an Error, or "hang" (ignores being stopped).
async function start(t, { name = "Student laptop comparison", provider = "openai", account = { access_token: "t", expires_at: Date.now() + 3600_000 }, wordMs = 1 } = {}) {
  const store = connectedStore();
  store.update((s) => {
    s.accounts[provider] = account;
    s.primary = { provider, model: "m-1", name: "M 1" };
  });
  const fake = fakeProviders({});
  const naming = [];
  const steps = Array.isArray(name) ? name : null;
  const model = {
    listModels: async () => [{ id: "m-1", name: "M 1", levels: ["low", "high"] }],
    freshAccount: async (a) => a,
    async *stream(acct, req, { signal } = {}) {
      if (isNaming(req)) {
        const entry = { acct, model: req.model, prompt: req.messages.at(-1).content };
        naming.push(entry);
        const step = steps ? steps.shift() : name;
        if (step === "hang") {
          signal?.addEventListener("abort", () => (entry.stopped = true));
          await sleep(1500);
          yield { type: "text", text: "Too late" };
        } else if (step instanceof Error) throw step;
        else yield { type: "text", text: step };
        return;
      }
      for (const w of ["Here ", "is ", "my ", "answer"]) {
        await sleep(wordMs);
        yield { type: "text", text: w };
      }
      yield { type: "finish", reason: "stop" };
    },
  };
  const app = createApp({ store, providers: { ...fake.providers, [provider]: model }, port: 0, autoStartTasks: false });
  t.after(() => app.close());
  const base = `http://127.0.0.1:${await app.listen(0)}`;
  const post = (p, body) => fetch(base + p, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const say = async (text, conversationId) => {
    const lines = (await (await post("/api/chat", { text, conversationId })).text()).trim().split("\n").map((l) => JSON.parse(l));
    return { id: lines[0].conversationId, last: lines.at(-1) };
  };
  const chat = (id) => store.getConversation(id);
  const named = async (id) => {
    for (let i = 0; i < 100 && chat(id).autoTitle; i++) await sleep(10);
    return chat(id).title;
  };
  return { store, naming, post, say, chat, named };
}

const LONG = "hey can you please compare the best budget laptops for students in india, i will mostly use it for coding";

test("a new chat gets the name the model gives it, once", async (t) => {
  const s = await start(t);
  const { id, last } = await s.say(LONG);
  assert.equal(last.type, "done");
  assert.equal(await s.named(id), "Student laptop comparison");
  assert.equal(s.naming.length, 1);
  assert.equal(s.naming[0].acct.effort, "low", "the least effort the model has");
  assert.match(s.naming[0].prompt, /budget laptops[\s\S]*Here is my answer/);
  await s.say("and which is lightest?", id);
  await sleep(40);
  assert.equal(s.naming.length, 1, "later messages don't name it again");
  assert.equal(s.chat(id).messages.length, 4, "naming adds nothing to the chat");
});

test("a Claude plan uses its smallest model", async (t) => {
  const s = await start(t, { provider: "claude-code", account: { version: "2" } });
  const { id } = await s.say(LONG);
  await s.named(id);
  assert.deepEqual([s.naming[0].model, s.naming[0].acct.effort], ["haiku", ""]);
});

test("a key that may be billed is never used for a name", async (t) => {
  for (const [provider, account] of [["anthropic", { key: "k" }], ["gemini", { key: "k" }], ["zai", { key: "k", free: true, models: [{ id: "m-1", name: "M" }] }]]) {
    const s = await start(t, { provider, account });
    const { id } = await s.say(LONG);
    assert.equal(await s.named(id), "Budget laptops students india", provider);
    assert.equal(s.naming.length, 0, provider);
  }
  const free = await start(t, { provider: "gemini", account: { key: "k", free: true, models: [{ id: "m-1", name: "M" }] } });
  const { id } = await free.say(LONG);
  assert.equal(await free.named(id), "Student laptop comparison");
});

test("a failed or useless name falls back to a plain one and rests no model", async (t) => {
  for (const name of [new Error("limit"), "Sure! Here is a long sentence that is not a name at all", ""]) {
    const s = await start(t, { name });
    const { id } = await s.say(LONG);
    assert.equal(await s.named(id), "Budget laptops students india");
    assert.deepEqual(s.store.state.cooldowns, {});
    assert.equal(s.store.state.activity.length, 0);
  }
});

test("a new message stops the naming at once, and the chat is named after it", async (t) => {
  const s = await start(t, { name: ["hang", "Student laptop comparison"] });
  const { id } = await s.say(LONG);
  for (let i = 0; i < 50 && !s.naming.length; i++) await sleep(5);
  const began = Date.now();
  const { last } = await s.say("one more thing", id);
  assert.equal(last.type, "done");
  assert.ok(Date.now() - began < 700, "the reply didn't wait for the name");
  assert.equal(s.naming[0].stopped, true);
  assert.equal(await s.named(id), "Student laptop comparison");
});

test("a name the user typed is kept", async (t) => {
  const s = await start(t, { name: "hang" });
  const { id } = await s.say(LONG);
  await s.post(`/api/conversations/${id}`, { action: "rename", title: "My laptops" });
  await sleep(1700);
  assert.equal(s.chat(id).title, "My laptops");
});

test("deleting a chat while it is being named does no harm", async (t) => {
  const s = await start(t, { name: "hang" });
  const { id } = await s.say(LONG);
  await s.post(`/api/conversations/${id}`, { action: "delete" });
  await sleep(1700);
  assert.equal((await s.say("hello again")).last.type, "done");
});

test("names are tidied, and anything that isn't a name is refused", () => {
  assert.equal(cleanName('"Goa Trip Budget."'), "Goa Trip Budget");
  assert.equal(cleanName("**Title: Goa trip budget**\n\nHope that helps"), "Goa trip budget");
  assert.equal(cleanName("<think>what is it about</think>\nगोवा यात्रा बजट।"), "गोवा यात्रा बजट");
  assert.equal(cleanName("C++ memory leaks"), "C++ memory leaks");
  assert.equal(cleanName("I can't name this chat because it is empty"), "");
  assert.equal(cleanName("<think>never finished"), "");
  assert.equal(plainName("hi"), "Hi");
  assert.equal(plainName("What is this?"), "What is this");
  assert.equal(plainName("गोवा यात्रा का बजट बनाओ"), "गोवा यात्रा का बजट");
  assert.equal(plainName("```js\nx\n``` https://a.b/c"), "");
});
