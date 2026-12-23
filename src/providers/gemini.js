// Gemini through the user's own Gemini API key (free tier from Google AI Studio).
// Uses Google's OpenAI-compatible endpoint.
import { errorFromResponse } from "../errors.js";
import { streamChatCompletions } from "./chatcompletions.js";

const BASE = "https://generativelanguage.googleapis.com/v1beta/openai";

// Google lists every model it has, also the ones made for pictures, sound or robots.
const NOT_CHAT = /embedding|image|banana|tts|audio|live|transcribe|translate|robotics|computer-use/;
// No free tier (https://ai.google.dev/gemini-api/docs/pricing, December 2026).
const BILLED = /^gemini-4-(carbon|argon|neon)/;

// The list has ids only: "gemini-3.5-flash-lite" -> "Gemini 3.5 Flash-Lite", "gemma-4-31b-it" -> "Gemma 4 31B".
export const nameOf = (id) =>
  id
    .replace(/^(gemma.*)-it$/, "$1")
    .replace(/(\d)-(\d+)$/, "$1\u2011$2") // a date at the end stays together
    .split("-")
    .map((w) => (/^\d+[a-z]$|^[a-z]\d+[a-z]$/.test(w) ? w.toUpperCase() : w.charAt(0).toUpperCase() + w.slice(1)))
    .join(" ")
    .replace("\u2011", "-")
    .replace("Flash Lite", "Flash-Lite");

export async function listModels(account, { fetchImpl = fetch } = {}) {
  const res = await fetchImpl(`${BASE}/models`, { headers: { Authorization: `Bearer ${account.key}` } });
  if (!res.ok) throw await errorFromResponse(res, "gemini");
  const body = await res.json();
  return (body.data || [])
    .map((m) => m.id.replace(/^models\//, ""))
    .filter((id) => /^gemini|^gemma/.test(id) && !NOT_CHAT.test(id))
    .map((id) => ({ id, name: nameOf(id), ...(BILLED.test(id) ? { billed: true } : {}) }))
    .sort((a, b) => !!a.billed - !!b.billed);
}

export function stream(account, req, opts) {
  const { effort } = account;
  // Gemma only knows thinking on or off, by these names.
  const effortBody = /^gemma/.test(req.model || "") ? { reasoning_effort: effort === "off" ? "minimal" : "high" } : undefined;
  return streamChatCompletions({ url: `${BASE}/chat/completions`, key: account.key, provider: "gemini", effort, effortBody, ...req }, opts);
}
