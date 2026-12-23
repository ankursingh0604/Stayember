// Free backup models on the user's own free accounts: Gemini, GLM (Z.ai), GPT-OSS (Groq).
// The user signs up on the provider's own page, pastes the key once, and Stayember checks
// it with a real question. One entry here is all a new provider needs on the server.
//
// Checked in December 2026. Not included on purpose:
//   Cerebras - its free credit needs a payment method and ends after 30 days
//   Mistral  - free accounts no longer include API use
import { ProviderError } from "../errors.js";
import { streamChatCompletions } from "./chatcompletions.js";
import { fitPrompt } from "./online.js";
import { asSent } from "../effort.js";

export const FREE = {
  gemini: {
    url: "https://generativelanguage.googleapis.com/v1beta/openai",
    models: [
      { id: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen" },
      { id: "gemini-3.8-flash", name: "Gemini 3.8 Flash" },
      { id: "gemini-3.5-flash-lite", name: "Gemini 3.5 Flash-Lite" },
    ],
  },
  zai: {
    url: "https://api.z.ai/api/paas/v4",
    models: [{ id: "glm-4.7-flash", name: "GLM 4.7 Flash" }, { id: "glm-4.5-flash", name: "GLM 4.5 Flash" }],
  },
  groq: {
    url: "https://api.groq.com/openai/v1",
    models: [{ id: "openai/gpt-oss-120b", name: "GPT-OSS 120B" }, { id: "qwen/qwen3.8-27b", name: "Qwen 3.8 27B" }],
    // Groq's free plan takes 8,000 tokens a minute, question and answer together.
    maxPrompt: 18_000,
  },
};

// Automatic backup order: the strongest models first, and the one with the smallest memory last,
// so long chats reach a model that fits them.
export const FREE_ORDER = ["gemini", "openrouter", "zai", "groq"];

export async function* streamFree(provider, account, req, opts) {
  const p = FREE[provider];
  // Only the models listed above are used, so a key can't run up a bill through Stayember's backups.
  if (!p.models.some((m) => m.id === req.model)) {
    throw new ProviderError("rejected", "Only free models can be used as a backup.", { provider });
  }
  const messages = p.maxPrompt ? fitPrompt(req.messages, p.maxPrompt) : req.messages;
  const { effort } = account;
  // With a level set, Groq's Qwen would write its thinking into the reply itself.
  const effortBody =
    provider === "zai"
      ? { thinking: { type: effort === "off" ? "disabled" : "enabled" } }
      : req.model.startsWith("qwen/")
        ? { reasoning_effort: asSent(effort), reasoning_format: "hidden" }
        : undefined;
  yield* streamChatCompletions({ url: `${p.url}/chat/completions`, key: account.key, provider, effort, effortBody, ...req, messages }, opts);
}

// Tries the key with one tiny real question per model, so "connected" means it answers.
// Returns the models this key can use.
export async function checkFree(provider, key, { fetchImpl = fetch, timeoutMs = 45_000 } = {}) {
  const works = [];
  let lastError = null;
  const results = await Promise.allSettled(
    FREE[provider].models.map(async (m) => {
      const req = { model: m.id, messages: [{ role: "user", content: "Reply with just the word OK." }] };
      for await (const ev of streamFree(provider, { key }, req, { fetchImpl, signal: AbortSignal.timeout(timeoutMs) })) {
        if (ev.type === "text") return;
      }
      throw new ProviderError("transient", "The model gave an empty answer.", { provider });
    }),
  );
  results.forEach((r, i) => {
    // Out of usage this minute still proves that the key works.
    if (r.status === "fulfilled" || r.reason.kind === "limit" || r.reason.status === 429) works.push(FREE[provider].models[i]);
    else lastError = r.reason;
  });
  if (works.length) return works;
  if ((lastError.kind === "auth" && lastError.status !== 403) || (lastError.status !== 403 && /api key/i.test(lastError.message))) {
    throw new ProviderError("auth", "That key didn't work. Copy the whole key and paste it again.", { provider });
  }
  if (!(lastError instanceof ProviderError)) {
    throw new ProviderError("transient", "Couldn't reach the service. Check the internet connection and try again.", { provider });
  }
  if (lastError.kind === "transient") {
    throw new ProviderError("transient", "The service isn't answering right now. Your key may be fine, so try again in a minute.", { provider });
  }
  throw new ProviderError(lastError.kind, `The key was refused: ${lastError.message}`, { provider });
}

const adapter = (provider) => ({
  listModels: async (account) => account?.models || FREE[provider].models,
  stream: (account, req, opts) => streamFree(provider, account, req, opts),
});
export const zai = adapter("zai");
export const groq = adapter("groq");
