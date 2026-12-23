// Free backup models through OpenRouter, on the user's own OpenRouter account
// (connected with one click below, or with a pasted key).
// Only models whose id ends in ":free" are used, so the user is never billed.
import crypto from "node:crypto";
import { ProviderError, errorFromResponse } from "../errors.js";
import { streamChatCompletions } from "./chatcompletions.js";
import { SWITCH, asSent, cleanLevels } from "../effort.js";

const BASE = "https://openrouter.ai/api/v1";

// Best first. OpenRouter's list carries Design Arena's code score for many models, where people
// compare answers without seeing which model wrote them, so that decides where there is one.
// The others are slotted in between by hand, below any measured model they can't be shown to
// beat: Flint's own maker reports the best coding score of the free models, but nobody else
// has checked it. Looked at in December 2026.
const PLACES = [
  [/^z-ai\/glm-[5-9]/, 1300],
  [/^(deepseek|moonshotai)\//, 1200],
  [/^z-ai\//, 1200],
  [/^qwen\//, 1190],
  [/^nvidia\/nemotron-3(\.\d+)?-(super|ultra)/, 1185],
  [/^recursive\/flint/, 1180],
  [/^particle-ai\//, 1170],
  [/^prime-intellect\//, 1160],
  [/^openai\/gpt-oss/, 1120],
  [/^google\/gemma/, 1100],
  [/^nvidia\/nemotron-3\.5-lightning/, 1090],
  [/^(meta-llama|mistralai|nvidia)\//, 1080],
];
// Models too small or too narrow to take over someone's work, and "~" names, which only point
// at another model on the list. Never picked automatically.
const LAST = /^(~|scaledown\/|liquid\/lfm|perplexity\/decider|respan\/|langchain\/)|rerank|safety|guard|embed/;
export const canTakeOver = (m) => !LAST.test(m.id);

function score(m) {
  if (LAST.test(m.id)) return 0;
  const measured = m.benchmarks?.design_arena?.find?.((x) => x.arena === "models" && x.category === "codecategories")?.elo;
  return measured > 0 ? measured : PLACES.find(([re]) => re.test(m.id))?.[1] || 1000;
}

// Levels where the model has them, thinking on or off where it only has that.
function levelsOf(m) {
  if (m.supported_parameters?.includes("reasoning_effort") && m.reasoning?.supported_efforts) return cleanLevels(m.reasoning.supported_efforts);
  return m.supported_parameters?.includes("reasoning") && m.reasoning?.mandatory === false ? SWITCH : [];
}

export function pickFreeModels(data, now = Date.now()) {
  return (data || [])
    .filter((m) => typeof m.id === "string" && m.id.endsWith(":free"))
    .filter((m) => {
      const out = m.architecture?.output_modalities;
      return !out || out.includes("text");
    })
    .filter((m) => !(Date.parse(m.expiration_date) <= now))
    .sort((a, b) => score(b) - score(a) || (b.context_length || 0) - (a.context_length || 0) || String(a.name).localeCompare(String(b.name)))
    .map((m) => ({
      id: m.id,
      name: (m.name || m.id).replace(/\s*\(free\)\s*$/i, ""),
      context: m.context_length || null,
      vision: !!m.architecture?.input_modalities?.includes("image"),
      tools: Array.isArray(m.supported_parameters) ? m.supported_parameters.includes("tools") : null,
      levels: levelsOf(m),
      ...(Date.parse(m.expiration_date) ? { until: m.expiration_date } : {}), // the last day it is free
    }));
}

// Free models can be down for hours. OpenRouter publishes how many requests to each one worked
// in the last half hour, so one that mostly fails goes behind those that work.
const WORKS = 50; // percent
async function mostlyFails(id, fetchImpl) {
  try {
    const res = await fetchImpl(`${BASE}/models/${id}/endpoints`, { signal: AbortSignal.timeout(2500) });
    const up = (await res.json()).data.endpoints.map((e) => e.uptime_last_30m).filter((n) => typeof n === "number");
    return up.length > 0 && Math.max(...up) < WORKS;
  } catch {
    return false; // not known, so it keeps its place
  }
}

let cache = null;
let loading = null;
export function listFreeModels({ fetchImpl = fetch } = {}) {
  if (cache && Date.now() - cache.at < 15 * 60_000) return Promise.resolve(cache.models);
  loading ||= loadFreeModels(fetchImpl).finally(() => (loading = null));
  return loading;
}
export async function loadFreeModels(fetchImpl) {
  const res = await fetchImpl(`${BASE}/models`);
  if (!res.ok) throw await errorFromResponse(res, "openrouter");
  const models = pickFreeModels((await res.json()).data);
  const down = new Set();
  await Promise.all(models.filter(canTakeOver).slice(0, 12).map(async (m) => (await mostlyFails(m.id, fetchImpl)) && down.add(m.id)));
  const at = (m) => (!canTakeOver(m) ? 2 : down.has(m.id) ? 1 : 0);
  const sorted = models.map((m) => (down.has(m.id) ? { ...m, down: true } : m)).sort((a, b) => at(a) - at(b));
  cache = { models: sorted, at: Date.now() };
  return sorted;
}

export async function checkKey(account, { fetchImpl = fetch, signal } = {}) {
  const res = await fetchImpl(`${BASE}/key`, { signal, headers: { Authorization: `Bearer ${account.key}` } });
  if (!res.ok) throw await errorFromResponse(res, "openrouter");
  return (await res.json()).data;
}

export async function* stream(account, req, opts) {
  if (!req.model?.endsWith(":free")) {
    throw new ProviderError("rejected", "Only free models can be used as a backup.", { provider: "openrouter" });
  }
  const { effort } = account;
  const effortBody = { reasoning: effort === "on" ? { enabled: true } : { effort: asSent(effort) } };
  try {
    yield* streamChatCompletions(
      { url: `${BASE}/chat/completions`, key: account.key, provider: "openrouter", extraHeaders: { "X-Title": "Stayember" }, effort, effortBody, ...req },
      opts,
    );
  } catch (e) {
    // Free models come and go. Only the list tells that apart from other "not found" answers.
    if (e.status === 404) {
      const list = await listFreeModels(opts).catch(() => null);
      if (list?.length && !list.some((m) => m.id === req.model)) throw new ProviderError("gone", "This model is no longer free on OpenRouter. Pick another one in Models", { provider: "openrouter", status: 404 });
    }
    throw e;
  }
}

// One-click connect (OpenRouter's OAuth PKCE flow, openrouter.ai/docs/guides/overview/auth/oauth).
// The user signs in or signs up on OpenRouter's own page and approves Stayember once;
// OpenRouter then gives Stayember a key on the user's own account, so every user has
// their own free allowance. Stayember never sees their OpenRouter password.
export function createAuthorization(callbackUrl) {
  const verifier = crypto.randomBytes(32).toString("base64url");
  const challenge = crypto.createHash("sha256").update(verifier).digest("base64url");
  const state = crypto.randomBytes(16).toString("base64url");
  const cb = new URL(callbackUrl);
  cb.searchParams.set("state", state);
  const url = new URL("https://openrouter.ai/auth");
  url.searchParams.set("callback_url", cb.toString());
  url.searchParams.set("code_challenge", challenge);
  url.searchParams.set("code_challenge_method", "S256");
  url.searchParams.set("key_label", "Stayember (free models)");
  return { url: url.toString(), pending: { state, verifier, createdAt: Date.now() } };
}

export async function completeAuthorization(query, pending, { fetchImpl = fetch } = {}) {
  if (!pending || query.state !== pending.state) throw new ProviderError("auth", "This sign-in link has expired or was already used. Press Connect to try again.", { provider: "openrouter" });
  if (!query.code) throw new ProviderError("auth", "The connection wasn't approved on OpenRouter. Press Connect to try again.", { provider: "openrouter" });
  const res = await fetchImpl(`${BASE}/auth/keys`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ code: query.code, code_verifier: pending.verifier, code_challenge_method: "S256" }),
  });
  if (!res.ok) {
    const err = await errorFromResponse(res, "openrouter");
    err.message = res.status >= 500 || res.status === 429 ? "OpenRouter isn't answering right now. Try again in a minute." : "OpenRouter didn't accept the approval. Press Connect to try again.";
    throw err;
  }
  const body = await res.json().catch(() => ({}));
  if (!body.key) throw new ProviderError("auth", "OpenRouter didn't return a key. Press Connect to try again.", { provider: "openrouter" });
  return { key: body.key, via: "connect", connectedAt: Date.now() };
}
