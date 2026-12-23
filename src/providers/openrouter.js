// Free backup models through OpenRouter, on the user's own OpenRouter account
// (connected with one click below, or with a pasted key).
// Only models whose id ends in ":free" are used, so the user is never billed.
import crypto from "node:crypto";
import { ProviderError, errorFromResponse } from "../errors.js";
import { streamChatCompletions } from "./chatcompletions.js";
import { SWITCH, asSent, cleanLevels } from "../effort.js";

const BASE = "https://openrouter.ai/api/v1";

// Families shown first, in this order.
const PREFERRED = ["z-ai/glm", "deepseek/", "moonshotai/", "qwen/", "nvidia/nemotron-3-ultra", "google/gemma", "meta-llama/", "openai/gpt-oss", "mistralai/", "nvidia/"];
// Narrow tools rather than general chat models; never picked automatically.
const SKIP = ["scaledown/", "liquid/lfm", "recursive/"];

function rank(id) {
  const bare = id.replace(/^~/, "");
  if (SKIP.some((p) => bare.startsWith(p))) return PREFERRED.length + 1;
  const i = PREFERRED.findIndex((p) => bare.startsWith(p));
  return i === -1 ? PREFERRED.length : i;
}

// Levels where the model has them, thinking on or off where it only has that.
function levelsOf(m) {
  if (m.supported_parameters?.includes("reasoning_effort") && m.reasoning?.supported_efforts) return cleanLevels(m.reasoning.supported_efforts);
  return m.supported_parameters?.includes("reasoning") && m.reasoning?.mandatory === false ? SWITCH : [];
}

export function pickFreeModels(data) {
  return (data || [])
    .filter((m) => typeof m.id === "string" && m.id.endsWith(":free"))
    .filter((m) => {
      const out = m.architecture?.output_modalities;
      return !out || out.includes("text");
    })
    .map((m) => ({
      id: m.id,
      name: (m.name || m.id).replace(/\s*\(free\)\s*$/i, ""),
      context: m.context_length || null,
      vision: !!m.architecture?.input_modalities?.includes("image"),
      tools: Array.isArray(m.supported_parameters) ? m.supported_parameters.includes("tools") : null,
      levels: levelsOf(m),
    }))
    .sort((a, b) => rank(a.id) - rank(b.id) || (b.context || 0) - (a.context || 0) || a.name.localeCompare(b.name));
}

let cache = null;
export async function listFreeModels({ fetchImpl = fetch } = {}) {
  if (cache && Date.now() - cache.at < 15 * 60_000) return cache.models;
  const res = await fetchImpl(`${BASE}/models`);
  if (!res.ok) throw await errorFromResponse(res, "openrouter");
  const models = pickFreeModels((await res.json()).data);
  cache = { models, at: Date.now() };
  return models;
}

export async function checkKey(account, { fetchImpl = fetch } = {}) {
  const res = await fetchImpl(`${BASE}/key`, { headers: { Authorization: `Bearer ${account.key}` } });
  if (!res.ok) throw await errorFromResponse(res, "openrouter");
  return (await res.json()).data;
}

export async function* stream(account, req, opts) {
  if (!req.model?.endsWith(":free")) {
    throw new ProviderError("rejected", "Only free models can be used as a backup.", { provider: "openrouter" });
  }
  const { effort } = account;
  const effortBody = { reasoning: effort === "on" ? { enabled: true } : { effort: asSent(effort) } };
  yield* streamChatCompletions(
    { url: `${BASE}/chat/completions`, key: account.key, provider: "openrouter", extraHeaders: { "X-Title": "Stayember" }, effort, effortBody, ...req },
    opts,
  );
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
