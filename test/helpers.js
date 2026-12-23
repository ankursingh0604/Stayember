import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Store } from "../src/store.js";
import { ProviderError } from "../src/errors.js";

// A folder for one test file, removed when its tests are over.
const made = [];
export function tmpDir(name = "stayember-test-") {
  made.push(fs.mkdtempSync(path.join(os.tmpdir(), name)));
  return made.at(-1);
}
process.on("exit", () => {
  for (const dir of made) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {} // Windows keeps a file that is still in use
  }
});

export function tmpStore() {
  return new Store(tmpDir());
}

// The small extra request that names a new chat (src/names.js). The scripted models give it
// an empty answer without using up a step; test/names.test.js covers it.
export const isNaming = (req) => /short name for a list of chats/.test(String(req.messages.at(-1).content));

// Scripted fake providers. script[provider] is a list of steps, one per call:
//   { text: "..." }                 reply with this text
//   { tool: {id, name, arguments} } reply with a tool call
//   { error: "limit" }              fail before any output
//   { text: "par", error: "limit" } fail after some output
//   { text: "...", length: true }   reach the model's longest reply
// A step may also be a function (request) => step.
export function fakeProviders(script = {}) {
  const calls = [];
  const make = (name) => ({
    async *stream(acct, req) {
      if (isNaming(req)) return;
      calls.push({ provider: name, model: req.model, messages: req.messages, tools: req.tools });
      let step = (script[name] || []).shift();
      if (typeof step === "function") step = step(req);
      if (!step) step = { error: "limit" };
      if (step.text) yield { type: "text", text: step.text };
      if (step.tool) yield { type: "tool", index: 0, ...step.tool };
      if (step.error) throw new ProviderError(step.error, `${name} ${step.error}`, { provider: name });
      yield { type: "finish", reason: step.length ? "length" : step.tool ? "tool_calls" : "stop" };
    },
    listModels: async () => [{ id: `${name}-model`, name: `${name} model` }],
  });
  return {
    calls,
    providers: {
      openai: { ...make("openai"), freshAccount: async (a) => a },
      gemini: make("gemini"),
      anthropic: make("anthropic"),
      openrouter: {
        ...make("openrouter"),
        listFreeModels: async () => [
          { id: "z-ai/glm-4.5-air:free", name: "GLM 4.5 Air", tools: true },
          { id: "deepseek/deepseek-chat:free", name: "DeepSeek", tools: true },
          { id: "qwen/qwen3:free", name: "Qwen 3", tools: true },
        ],
        checkKey: async () => ({}),
      },
    },
  };
}

export function connectedStore() {
  const store = tmpStore();
  store.update((s) => {
    s.accounts.openai = { access_token: "t", expires_at: Date.now() + 3600_000 };
    s.accounts.openrouter = { key: "or" };
    s.primary = { provider: "openai", model: "gpt-x" };
  });
  return store;
}

// Streaming fake models used by the handoff and terminal tests.
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const PLAN = JSON.stringify({ steps: [1, 2, 3, 4].map((n) => ({ title: `Part ${n}`, instructions: `Write part ${n}` })) });

// A model that streams word by word and can run out of usage after a number of calls
// or after a number of words in a given call.
export function streamingModel(name, { outAfterCalls = Infinity, cutCall = -1, cutAfterWords = 0, onCall } = {}) {
  let calls = 0;
  return {
    async *stream(_acct, req) {
      const n = calls++;
      onCall?.(name, req, n);
      if (n >= outAfterCalls) throw new ProviderError("limit", `${name} usage limit reached`, { provider: name });
      const last = req.messages.at(-1).content;
      let text;
      if (/only JSON/.test(last)) text = PLAN;
      else if (/Carry on from exactly/.test(last)) text = `${name} finished the cut-off part.`;
      else if (/Now do step (\d)/.test(last)) text = `Part ${last.match(/Now do step (\d)/)[1]} written by ${name} with several words of detail here.`;
      else if (/finished result/.test(last)) text = `Final report by ${name}.`;
      else text = `Chat reply from ${name} that goes on for a while with many words.`;
      const words = text.split(" ");
      for (let i = 0; i < words.length; i++) {
        if (n === cutCall && i === cutAfterWords) throw new ProviderError("limit", `${name} usage limit reached`, { provider: name });
        await sleep(5);
        yield { type: "text", text: (i ? " " : "") + words[i] };
      }
      yield { type: "finish", reason: "stop" };
    },
    listModels: async () => [{ id: `${name}-m`, name }],
  };
}

export function freeList() {
  return {
    listFreeModels: async () => [
      { id: "z-ai/glm-5.3:free", name: "GLM 5.3", tools: true },
      { id: "google/gemma-4:free", name: "Gemma 4", tools: true },
    ],
    checkKey: async () => ({}),
  };
}

