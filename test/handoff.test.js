// End-to-end check of the main promise: when the main model runs out partway through
// work, a backup carries on with the same work straight away, keeping what was done.
// Runs through the real local server and task runner with fake models that stream
// slowly, like real ones.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createApp } from "../src/server.js";
import { ProviderError } from "../src/errors.js";
import { continuationMessages, joinContinuation } from "../src/engine.js";
import { readSSE } from "../src/sse.js";
import { streamChatCompletions } from "../src/providers/chatcompletions.js";
import { connectedStore, streamingModel as model, freeList as free, sleep } from "./helpers.js";

async function start(providers) {
  const store = connectedStore();
  const app = createApp({ store, providers, port: 0, autoStartTasks: false });
  app.engine.pause = async () => {};
  const port = await app.listen(0);
  const base = `http://127.0.0.1:${port}`;
  const post = (p, body) => fetch(base + p, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  return { app, store, base, post };
}

test("task: limit runs out between steps and mid-reply; backups carry on at once and nothing is lost", async (t) => {
  const seen = [];
  const onCall = (name, req, n) => seen.push({ name, at: Date.now(), last: req.messages.at(-1).content, prev: req.messages.at(-2) });
  // ChatGPT: plan + part 1, then out of usage. GLM: part 2, then runs out halfway through part 3.
  const providers = {
    openai: { ...model("ChatGPT", { outAfterCalls: 2, onCall }), freshAccount: async (a) => a },
    openrouter: (() => {
      const glm = model("GLM", { cutCall: 1, cutAfterWords: 4, onCall });
      const gemma = model("Gemma", { onCall });
      return { ...free(), stream: (a, req, o) => (req.model.startsWith("z-ai") ? glm : gemma).stream(a, req, o) };
    })(),
  };
  const s = await start(providers);
  t.after(() => s.app.close());

  const { task } = await (await s.post("/api/tasks", { goal: "Write a 4-part report" })).json();
  const t0 = Date.now();
  s.app.tasks.kick();
  let done;
  for (let i = 0; i < 200; i++) {
    done = await (await fetch(`${s.base}/api/tasks/${task.id}`)).json();
    if (!["queued", "running"].includes(done.status)) break;
    await sleep(25);
  }
  const ms = Date.now() - t0;

  assert.equal(done.status, "done");
  // Every part kept, each by the model that wrote it, in order.
  assert.deepEqual(
    done.steps.map((st) => st.output),
    [
      "Part 1 written by ChatGPT with several words of detail here.",
      "Part 2 written by GLM with several words of detail here.",
      "Part 3 written Gemma finished the cut-off part.",
      "Part 4 written by Gemma with several words of detail here.",
    ],
  );
  // Part 1 was not redone after the switch.
  assert.equal(seen.filter((c) => /Now do step 1/.test(c.last)).length, 1);
  // GLM's part 2 prompt included ChatGPT's part 1 (the context moved over).
  assert.match(seen.find((c) => c.name === "GLM" && /Now do step 2/.test(c.last)).last, /Part 1 written by ChatGPT/);
  // Gemma was handed GLM's half-written part 3 and asked to finish it.
  const handoff = seen.find((c) => c.name === "Gemma" && /Carry on from exactly/.test(c.last));
  assert.equal(handoff.prev.content, "Part 3 written"); // GLM ran out after 4 words, and the last one is written again
  // "Instantly": the whole job, both switches included, took well under a second of
  // Stayember's own time (the fake models stream for about 5 ms a word).
  assert.ok(ms < 2000, `took ${ms} ms`);
  if (process.env.STAYEMBER_SHOW_TIMES) console.log(`whole task: ${ms} ms`);
  for (const [a, b] of [["ChatGPT", "GLM"], ["GLM", "Gemma"]]) {
    const lastA = seen.filter((c) => c.name === a).at(-1).at;
    const firstB = seen.find((c) => c.name === b).at;
    assert.ok(firstB - lastA < 200, `${a} -> ${b} gap ${firstB - lastA} ms`);
    if (process.env.STAYEMBER_SHOW_TIMES) console.log(`${a} -> ${b}: ${firstB - lastA} ms`);
  }
  assert.ok(done.log.some((l) => /ran out mid-reply/.test(l.text)));
  assert.ok(done.log.some((l) => /continued on/.test(l.text)));
  // The log says who took over between steps too, and a shared step names both writers.
  assert.ok(done.log.some((l) => /^Step 2: ChatGPT · gpt-x ran out, so GLM 5\.3 \(free\) took over\.$/.test(l.text)), JSON.stringify(done.log.map((l) => l.text)));
  assert.deepEqual(done.steps.map((st) => st.continuedFrom), [undefined, undefined, "GLM 5.3 (free)", undefined]);
});

test("chat: a reply cut off mid-way is finished by the next model, text kept on screen", async (t) => {
  const providers = {
    openai: { ...model("ChatGPT", { cutCall: 0, cutAfterWords: 5 }), freshAccount: async (a) => a },
    openrouter: { ...free(), ...model("GLM") },
  };
  const s = await start(providers);
  t.after(() => s.app.close());
  const res = await s.post("/api/chat", { text: "hello" });
  const ev = (await res.text()).trim().split("\n").map((l) => JSON.parse(l));
  assert.ok(ev.some((e) => e.type === "handoff" && e.from === "ChatGPT · gpt-x"));
  assert.ok(!ev.some((e) => e.type === "reset"), "the text already shown is not thrown away");
  const shown = ev.reduce((text, e) => (e.type === "delta" ? text + e.text : e.type === "replace" ? e.text : text), "");
  const msg = ev.at(-1).message;
  assert.equal(msg.content, "Chat reply from ChatGPT GLM finished the cut-off part."); // the word it was cut at is the next model's
  assert.equal(shown, msg.content);
  assert.equal(msg.continuedFrom, "ChatGPT · gpt-x");
});

test("chat: when three models in a row stop mid-reply, the fourth still finishes it", async (t) => {
  const cut = (name) => model(name, { cutCall: 0, cutAfterWords: 3 });
  const or = { "z-ai/glm-5.3:free": cut("GLM"), "google/gemma-4:free": cut("Gemma"), "qwen/q:free": model("Qwen") };
  const providers = {
    openai: { ...cut("ChatGPT"), freshAccount: async (a) => a },
    openrouter: { ...free(), listFreeModels: async () => Object.keys(or).map((id) => ({ id, name: id, tools: true })), stream: (a, req, o) => or[req.model].stream(a, req, o) },
  };
  const s = await start(providers);
  t.after(() => s.app.close());
  s.store.update((st) => (st.settings.backupCount = 3));
  const events = (await (await s.post("/api/chat", { text: "hi" })).text()).trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(events.filter((e) => e.type === "handoff").length, 3);
  assert.equal(events.at(-1).type, "done");
  assert.match(events.at(-1).message.content, /Qwen finished the cut-off part/);
});

// A model that answers with these pieces, one list for each call. An Error ends the call.
function scripted(calls) {
  let n = 0;
  return {
    listModels: async () => [],
    async *stream() {
      for (const piece of calls[Math.min(n++, calls.length - 1)]) {
        if (piece instanceof Error) throw piece;
        yield { type: "text", text: piece };
      }
      yield { type: "finish", reason: "stop" };
    },
  };
}
const dropped = () => new ProviderError("transient", "Claude Code stopped (exit 1).", {});
const events = async (res) => (await res.text()).trim().split("\n").map((l) => JSON.parse(l));

test("a reply cut off inside a word is joined without a gap or a repeat", () => {
  assert.equal(joinContinuation("the lamp. These heavy len", "lamp. These heavy lenses turn"), "the lamp. These heavy lenses turn");
  assert.equal(joinContinuation("the lamp turns.\n\nThese heavy", "lamp turns. These heavy lenses"), "the lamp turns.\n\nThese heavy lenses");
  assert.equal(joinContinuation("one two three four ", "two three four five"), "one two three four five");
  // The next model is given the text without its last word, which it then writes in full.
  const given = (text) => continuationMessages([], text)[0].content;
  assert.equal(given("every ten se"), "every ten");
  assert.equal(joinContinuation("every ten se", " seconds, day"), "every ten seconds, day");
  assert.equal(joinContinuation("a fairly small l", "lamp"), "a fairly small lamp");
  assert.equal(joinContinuation("a fairly small l", "bulb"), "a fairly small bulb");
  assert.equal(joinContinuation("the beam sweeps past", "past a mariner"), "the beam sweeps past a mariner");
  assert.equal(joinContinuation("it sweeps past the", "past a mariner"), "it sweeps past a mariner");
  assert.equal(joinContinuation("a list\n- One\n- Tw", "- Two"), "a list\n- One\n- Two");
  assert.equal(joinContinuation("the sea and", ", at night, the shore"), "the sea, at night, the shore");
  assert.equal(joinContinuation("dangerous water.\n\n**", ", with white for safe"), "dangerous water, with white for safe");
  assert.equal(joinContinuation("dangerous water. Sailors", ". Ships know"), "dangerous water. Ships know");
  assert.equal(joinContinuation("is it safe? Sailors", ", then"), "is it safe? then");
  assert.equal(joinContinuation("open the file", ".env now"), "open the .env now");
  assert.equal(joinContinuation("it ends here.", "here.\n\nNext"), "it ends here.\n\nNext");
  assert.equal(joinContinuation("it ends here. Bu", "\n\nNext"), "it ends here.\n\nNext");
  assert.equal(joinContinuation("it was cut he", ""), "it was cut he");
  assert.equal(given("灯台は船に"), "灯台は船に");
  assert.equal(joinContinuation("灯台は船に", "光を送る"), "灯台は船に光を送る");
  assert.equal(joinContinuation("and it ends here.", "it ends here.\n\nNext part"), "and it ends here.\n\nNext part");
  assert.equal(joinContinuation("cat", "catalog"), "cat catalog");
});

test("chat: when every model's connection drops, the reply is still finished, and says who wrote it", async (t) => {
  const providers = {
    openai: { ...scripted([["The lamp turns. These heavy len", dropped()], ["here These heavy lenses float on mercury."]]), freshAccount: async (a) => a },
    openrouter: { ...free(), ...scripted([["turns. These heavy lenses are here", dropped()]]) },
  };
  const s = await start(providers);
  t.after(() => s.app.close());
  s.store.update((st) => (st.backups = [{ provider: "openrouter", model: "z-ai/glm-5.3:free", name: "GLM 5.3" }]));
  const ev = await events(await s.post("/api/chat", { text: "hi" }));
  const last = ev.at(-1);
  assert.equal(last.type, "done", JSON.stringify(last));
  assert.equal(ev.filter((e) => e.type === "delta").map((e) => e.text).join(""), last.message.content);
  assert.ok(last.message.content.startsWith("The lamp turns. These heavy lenses are here"));
  assert.equal(last.message.continuedFrom, "ChatGPT · gpt-x → GLM 5.3 (free)");
  assert.equal(last.message.label, "ChatGPT · gpt-x");
  assert.ok(!s.store.state.cooldowns.openai, "it answered, so it no longer rests");
  assert.ok(!s.store.state.activity.some((a) => /\.\)|\.\./.test(a.text)));
});

test("chat: the word a model was cut off in is corrected on the page when the next one picks another", async (t) => {
  const providers = {
    openai: { ...scripted([["A fairly small l", dropped()]]), freshAccount: async (a) => a },
    openrouter: { ...free(), ...scripted([["bulb is enough."]]) },
  };
  const s = await start(providers);
  t.after(() => s.app.close());
  const ev = await events(await s.post("/api/chat", { text: "hi" }));
  assert.deepEqual(ev.find((e) => e.type === "replace"), { type: "replace", text: "A fairly small bulb is enough.", tail: "bulb is enough." });
  assert.equal(ev.at(-1).message.content, "A fairly small bulb is enough.");
});

test("chat: a model that keeps dropping gets two more goes, then the reply stops with the right words", async (t) => {
  let calls = 0;
  const providers = {
    openai: { listModels: async () => [], freshAccount: async (a) => a, async *stream() { calls++; yield { type: "text", text: `Part ${calls} of this ` }; throw dropped(); } },
    openrouter: { ...free(), listFreeModels: async () => [] },
  };
  const s = await start(providers);
  t.after(() => s.app.close());
  const last = (await events(await s.post("/api/chat", { text: "hi" }))).at(-1);
  assert.equal(calls, 3);
  assert.equal(last.type, "error");
  assert.match(last.message, /^None of your models can answer right now/);
  assert.match(last.kept.content, /Part 1 of this Part 2 of this Part 3 of this/);
});

test("a stream that ends without a line break keeps its last line", async () => {
  const read = async (chunks) => {
    const out = [];
    for await (const { data } of readSSE(chunks)) out.push(data);
    return out;
  };
  assert.deepEqual(await read(["data: a\n\ndata: [DONE]"]), ["a", "[DONE]"]);
  assert.deepEqual(await read(["data: a\r\n\r\ndata: b\r"]), ["a", "b"]);
  const body = 'data: {"choices":[{"delta":{"content":"All of it"}}]}\n\ndata: {"choices":[{"delta":{},"finish_reason":"stop"}]}';
  const got = [];
  for await (const ev of streamChatCompletions({ url: "http://x", provider: "gemini", model: "m", messages: [] }, { fetchImpl: async () => new Response(body) })) got.push(ev);
  assert.deepEqual(got, [{ type: "text", text: "All of it" }, { type: "finish", reason: "stop" }]);
});

test("Gemini's own error at the end of a cut reply is read, and a busy model is tried again", async (t) => {
  const busy = '[{\n  "error": {\n    "code": 503,\n    "message": "This model is currently experiencing high demand.",\n    "status": "UNAVAILABLE"\n  }\n}\n]';
  const body = `data: {"choices":[{"delta":{"content":"Half of"}}]}\n\n${busy}`;
  await assert.rejects(
    async () => {
      for await (const _ of streamChatCompletions({ url: "http://x", provider: "gemini", model: "m", messages: [] }, { fetchImpl: async () => new Response(body) }));
    },
    (e) => e.kind === "transient" && e.status === 503 && /high demand/.test(e.message),
  );
  // Busy before it wrote anything, twice, with no other model connected.
  let calls = 0;
  const waits = [];
  const providers = {
    openai: { listModels: async () => [], freshAccount: async (a) => a, async *stream() { if (++calls < 3) throw new ProviderError("transient", "high demand", { status: 503 }); yield { type: "text", text: "Here it is" }; yield { type: "finish", reason: "stop" }; } },
    openrouter: { ...free(), listFreeModels: async () => [] },
  };
  const s = await start(providers);
  t.after(() => s.app.close());
  s.app.engine.pause = async (ms) => waits.push(ms);
  const last = (await events(await s.post("/api/chat", { text: "hi" }))).at(-1);
  assert.equal(last.type, "done");
  assert.equal(last.message.content, "Here it is");
  assert.deepEqual(waits, [2000, 8000]);
});
