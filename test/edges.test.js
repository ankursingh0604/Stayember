// Small situations that used to look wrong on screen.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { createApp } from "../src/server.js";
import { whenText } from "../src/engine.js";
import { ProviderError } from "../src/errors.js";
import { connectedStore, fakeProviders, isNaming, tmpStore } from "./helpers.js";

async function chat(script, texts = ["hi"]) {
  const store = connectedStore();
  const app = createApp({ store, providers: fakeProviders(script).providers, port: 0, autoStartTasks: false });
  const base = `http://127.0.0.1:${await app.listen(0)}`;
  const out = [];
  for (const text of texts) {
    const res = await fetch(`${base}/api/chat`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ text }) });
    out.push((await res.text()).trim().split("\n").map((l) => JSON.parse(l)));
  }
  const chain = await (await fetch(`${base}/api/chain`)).json();
  app.close();
  return { store, out, chain: chain.chain };
}

test("an empty answer is reported and not saved as a blank message", async () => {
  const { store, out } = await chat({ openai: [{}, {}].map(() => ({ text: "" })) });
  // The fake finishes without writing anything.
  assert.equal(out[0].at(-1).type, "error");
  assert.match(out[0].at(-1).message, /empty answer/);
  assert.deepEqual(store.state.conversations[0].messages.map((m) => m.role), ["user"]);
});

test("the screen is told why a backup took over, also on later messages", async () => {
  for (const kind of ["limit", "auth", "transient"]) {
    const { out, chain } = await chat({ openai: [{ error: kind }], openrouter: [{ text: "a" }, { text: "b" }] }, ["one", "two"]);
    for (const events of out) assert.equal(events.find((e) => e.type === "using").because, kind);
    assert.equal(chain[0].coolingReason, kind);
  }
});

test("a reset on another day names the day", () => {
  const now = new Date(2026, 11, 22, 10, 0).getTime();
  assert.doesNotMatch(whenText(now + 3600_000, now), /Dec/);
  assert.match(whenText(now + 3 * 86400_000, now), /25/);
});

test("a chat title never ends in half an emoji", () => {
  const store = tmpStore();
  const c = store.createConversation();
  store.addMessage(c.id, { role: "user", content: `${"a".repeat(59)}😀 more` });
  assert.equal(store.getConversation(c.id).title, `${"a".repeat(59)}😀`);
});

// A server whose main model writes `words` slowly, then finishes, stops (abort) or fails.
async function slowServer(steps) {
  const store = connectedStore();
  const fake = fakeProviders({});
  const seen = [];
  fake.providers.openai.stream = async function* (_a, req, { signal }) {
    if (isNaming(req)) return;
    seen.push(req.messages);
    const step = steps.shift();
    for (const w of step.words || []) {
      await new Promise((r) => setTimeout(r, step.ms || 5));
      if (signal?.aborted) throw new Error("aborted");
      yield { type: "text", text: w };
    }
    if (step.fail) throw new ProviderError("limit", "out", { provider: "openai" });
    yield { type: "finish", reason: "stop" };
  };
  const app = createApp({ store, providers: fake.providers, port: 0, autoStartTasks: false });
  const base = `http://127.0.0.1:${await app.listen(0)}`;
  const post = (body, signal) => fetch(`${base}/api/chat`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), signal });
  const events = async (res) => (await res.text()).trim().split("\n").map((l) => JSON.parse(l));
  return { app, store, seen, post, events, msgs: () => store.state.conversations[0].messages };
}

test("Stop keeps the half-written reply, and the next message follows it", async (t) => {
  const s = await slowServer([{ words: Array(200).fill("word "), ms: 10 }, { words: ["fine"] }]);
  t.after(() => s.app.close());
  const stop = new AbortController();
  const res = await s.post({ text: "hi" }, stop.signal);
  const reader = res.body.getReader();
  let got = "";
  while (!got.includes("word word")) got += new TextDecoder().decode((await reader.read()).value).replace(/\n|{"type":"delta","text":"|"}/g, "");
  stop.abort();
  await new Promise((r) => setTimeout(r, 60));
  assert.deepEqual(s.msgs().map((m) => [m.role, !!m.stopped]), [["user", false], ["assistant", true]]);
  assert.match(s.msgs()[1].content, /^word word/);
  const id = s.store.state.conversations[0].id;
  await s.events(await s.post({ conversationId: id, text: "go on" }));
  assert.deepEqual(s.msgs().map((m) => m.role), ["user", "assistant", "user", "assistant"]);
  assert.equal(s.seen[1][1].role, "assistant");
  assert.equal((await s.post({ conversationId: id, retry: true })).status, 409, "a finished reply isn't redone");
});

test("Try again answers the same message without repeating it, even while every model rests", async (t) => {
  const s = await slowServer([{ fail: true }, { words: ["now it works"] }]);
  t.after(() => s.app.close());
  let ev = await s.events(await s.post({ text: "hi" }));
  assert.equal(ev.at(-1).type, "error");
  const id = ev[0].conversationId;
  ev = await s.events(await s.post({ conversationId: id, retry: true }));
  assert.equal(ev.at(-1).message.content, "now it works");
  assert.deepEqual(s.msgs().map((m) => m.content), ["hi", "now it works"]);
});

test("a reply that failed half-way is kept, and Try again finishes it", async (t) => {
  const s = await slowServer([{ words: ["The first ", "ha"], fail: true }, { words: ["half and the rest."] }]);
  t.after(() => s.app.close());
  let ev = await s.events(await s.post({ text: "hi" }));
  assert.equal(ev.at(-1).type, "error");
  assert.equal(ev.at(-1).kept.content, "The first ha");
  assert.equal(s.msgs()[1].failed, true);
  ev = await s.events(await s.post({ conversationId: ev[0].conversationId, retry: true }));
  assert.equal(ev[0].carry, "The first ha");
  assert.equal(ev.at(-1).message.content, "The first half and the rest.");
  assert.equal(s.msgs().length, 2);
  assert.ok(!s.msgs()[1].stopped);
});

// The page's own el() skips an empty piece. The browser's functions write it out as "null".
test("no empty piece is handed to the browser, which would show it as the word null", () => {
  const dir = new URL("../public/", import.meta.url);
  let looked = 0;
  for (const file of fs.readdirSync(dir).filter((f) => f.endsWith(".js"))) {
    const code = fs.readFileSync(new URL(file, dir), "utf8");
    for (const { index, 0: call } of code.matchAll(/\.(replaceChildren|append|prepend|before|after)\(/g)) {
      let depth = 1;
      let own = ""; // what is handed over directly, without what is inside brackets
      for (let i = index + call.length; depth && i < code.length; i++) {
        if (")]}".includes(code[i])) depth--;
        if (depth === 1) own += code[i];
        if ("([{".includes(code[i])) depth++;
      }
      looked++;
      assert.doesNotMatch(own, /\bnull\b|\bundefined\b|&&/, `${file}: ${call}${own.trim().slice(0, 200)}`);
    }
  }
  assert.ok(looked > 40);
});
