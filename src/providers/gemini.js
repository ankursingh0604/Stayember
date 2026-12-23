// Gemini through the user's own Gemini API key (free tier from Google AI Studio).
// Uses Google's OpenAI-compatible endpoint.
import { errorFromResponse } from "../errors.js";
import { streamChatCompletions } from "./chatcompletions.js";

const BASE = "https://generativelanguage.googleapis.com/v1beta/openai";

export async function listModels(account, { fetchImpl = fetch } = {}) {
  const res = await fetchImpl(`${BASE}/models`, { headers: { Authorization: `Bearer ${account.key}` } });
  if (!res.ok) throw await errorFromResponse(res, "gemini");
  const body = await res.json();
  return (body.data || [])
    .map((m) => m.id.replace(/^models\//, ""))
    .filter((id) => /^gemini|^gemma/.test(id) && !/embedding|image|tts|audio|live/.test(id))
    .map((id) => ({ id, name: id }));
}

export function stream(account, req, opts) {
  const { effort } = account;
  // Gemma only knows thinking on or off, by these names.
  const effortBody = /^gemma/.test(req.model || "") ? { reasoning_effort: effort === "off" ? "minimal" : "high" } : undefined;
  return streamChatCompletions({ url: `${BASE}/chat/completions`, key: account.key, provider: "gemini", effort, effortBody, ...req }, opts);
}
