// The `stayember` terminal command, run as a real process against a local Stayember server
// with fake streaming models.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createApp } from "../src/server.js";
import { connectedStore, streamingModel as model, freeList as free } from "./helpers.js";

const BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "bin", "stayember.js");

function stayember(port, args, input) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [BIN, ...args], {
      env: { ...process.env, STAYEMBER_PORT: String(port), STAYEMBER_NO_SPAWN: "1", STAYEMBER_NO_BROWSER: "1", NO_COLOR: "1" },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    if (input !== undefined) child.stdin.end(input);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

async function start({ chatgptOutAfter = Infinity, glmCut = {} } = {}) {
  const providers = {
    openai: { ...model("ChatGPT", { outAfterCalls: chatgptOutAfter }), freshAccount: async (a) => a },
    openrouter: (() => {
      const glm = model("GLM", glmCut);
      const gemma = model("Gemma");
      return { ...free(), stream: (a, req, o) => (req.model.startsWith("z-ai") ? glm : gemma).stream(a, req, o) };
    })(),
  };
  const store = connectedStore();
  const app = createApp({ store, providers, port: 0 });
  const port = await app.listen(0);
  return { app, port, store };
}

test("stayember ask: streams a reply and shows when a backup finishes a cut-off reply", async (t) => {
  // ChatGPT is out from the start; GLM runs out after 3 words; Gemma finishes the same reply.
  const s = await start({ chatgptOutAfter: 0, glmCut: { cutCall: 0, cutAfterWords: 3 } });
  t.after(() => s.app.close());
  const r = await stayember(s.port, ["ask", "hello there"]);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /● GLM 5\.3 \(free\)/);
  assert.match(r.stdout, /Chat reply from/);
  assert.match(r.stdout, /⚡ GLM 5\.3 \(free\) ran out of usage mid-reply/);
  assert.match(r.stdout, /↪ Gemma 4 \(free\) continues the same reply:/);
  assert.match(r.stdout, /Gemma finished the cut-off part\./);
  const convo = s.store.state.conversations[0];
  assert.equal(convo.messages[1].content, "Chat reply Gemma finished the cut-off part.");
  assert.equal(convo.messages[1].continuedFrom, "GLM 5.3 (free)");
});

test("stayember ask reads a piped message; stayember status shows the chain and cooldowns", async (t) => {
  const s = await start({ chatgptOutAfter: 0 });
  t.after(() => s.app.close());
  const r = await stayember(s.port, ["ask"], "from a pipe");
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /Chat reply from GLM/);
  assert.equal(s.store.state.conversations[0].messages[0].content, "from a pipe");

  const st = await stayember(s.port, ["status"]);
  assert.equal(st.code, 0, st.stderr);
  assert.match(st.stdout, /● ChatGPT/);
  assert.match(st.stdout, /1\. +ChatGPT.*\[main\] +out of usage, back in/);
  assert.match(st.stdout, /▶ GLM 5\.3 \(free\).*ready/);
});

test("stayember task: follows a task to the end while ChatGPT runs out and backups carry on", async (t) => {
  const s = await start({ chatgptOutAfter: 2, glmCut: { cutCall: 1, cutAfterWords: 4 } });
  t.after(() => s.app.close());
  const r = await stayember(s.port, ["task", "Write a 4-part report"]);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /Task started/);
  assert.match(r.stdout, /Finished step 1: Part 1 +· ChatGPT/);
  assert.match(r.stdout, /Finished step 2: Part 2 +· GLM 5\.3 \(free\)/);
  assert.match(r.stdout, /ran out mid-reply\. Handing the same reply to the next model/);
  assert.match(r.stdout, /continued on Gemma 4 \(free\) from where GLM 5\.3 \(free\) stopped/);
  assert.match(r.stdout, /Result +\(written by Gemma 4 \(free\)\)/);
  assert.match(r.stdout, /Final report by Gemma\./);

  const list = await stayember(s.port, ["tasks"]);
  assert.match(list.stdout, /1 +done 4\/4 +Write a 4-part report/);
  const show = await stayember(s.port, ["show", "1"]);
  assert.match(show.stdout, /✓ 3\. Part 3 +· GLM 5\.3 \(free\) → Gemma 4 \(free\)/);
  const del = await stayember(s.port, ["delete", "1", "-y"]);
  assert.match(del.stdout, /Deleted/);
  assert.equal(s.store.state.tasks.length, 0);
});

test("stayember chat: a short session with commands", async (t) => {
  const s = await start();
  t.after(() => s.app.close());
  const r = await stayember(s.port, ["chat"], "first message\n/new\nsecond \\\nline two\n/history\n/quit\n");
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /● ChatGPT/);
  assert.equal(s.store.state.conversations.length, 2);
  const texts = s.store.state.conversations.map((c) => c.messages[0].content).sort();
  assert.deepEqual(texts, ["first message", "second \nline two"]);
  assert.match(r.stdout, / 1  .+\n +2  /);
});

test("stayember: helpful errors", async (t) => {
  const s = await start();
  t.after(() => s.app.close());
  const bad = await stayember(s.port, ["use", "nope"]);
  assert.equal(bad.code, 1);
  assert.match(bad.stderr, /Say which account/);
  const down = await stayember(1, ["status"]);
  assert.equal(down.code, 1);
  assert.match(down.stderr, /isn't running/);
  const help = await stayember(s.port, ["help"]);
  assert.match(help.stdout, /stayember connect <chatgpt\|claude/);
});
