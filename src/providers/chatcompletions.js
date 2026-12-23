// Shared streaming client for OpenAI-style /chat/completions endpoints
// (Gemini's OpenAI-compatible endpoint and OpenRouter).
//
// Every adapter yields the same internal events:
//   { type: "text", text }
//   { type: "tool", index, id?, name?, arguments? }   (pieces of a tool call)
//   { type: "finish", reason }                       ("stop" | "tool_calls" | "length")
//   { type: "usage", usage }                         (what is left, see usage.js; kept by the engine)
import { ProviderError, errorFromResponse, errorInReply } from "../errors.js";
import { readSSE } from "../sse.js";
import { asSent, refusesEffort } from "../effort.js";
import { groqUsage } from "../usage.js";

// Internal messages already use the chat-completions shape; keep only known fields.
// Gemini signs its tool calls and refuses a conversation where a signature is missing, so
// they go back to it, and calls made by another model get the value Google's documentation
// gives for that. Other services never see them.
const UNSIGNED = { google: { thought_signature: "skip_thought_signature_validator" } };

export function toChatMessages(messages, { signed = false } = {}) {
  return messages.map((m) => {
    const out = { role: m.role, content: m.content ?? null };
    if (m.tool_calls?.length) {
      out.tool_calls = m.tool_calls.map(({ extra_content, ...tc }, i) => {
        if (!signed) return tc;
        const extra = extra_content || (i === 0 ? UNSIGNED : null);
        return extra ? { ...tc, extra_content: extra } : tc;
      });
    }
    if (m.tool_call_id) out.tool_call_id = m.tool_call_id;
    if (m.name && m.role === "tool") out.name = m.name;
    return out;
  });
}

export async function* streamChatCompletions(
  { url, key, provider, model, messages, tools, toolChoice, extraHeaders = {}, extraBody = {}, effort, effortBody },
  { fetchImpl = fetch, signal } = {},
) {
  const body = { ...extraBody, model, messages: toChatMessages(messages, { signed: provider === "gemini" && /^gemini/.test(model || "") }), stream: true };
  if (tools?.length) {
    body.tools = tools;
    if (toolChoice) body.tool_choice = toolChoice;
  }
  const post = (extra) =>
    fetchImpl(url, {
      method: "POST",
      signal,
      headers: { ...(key ? { Authorization: `Bearer ${key}` } : {}), "Content-Type": "application/json", ...extraHeaders },
      body: JSON.stringify({ ...body, ...extra }),
    });
  let res = await post(effort ? effortBody || { reasoning_effort: asSent(effort) } : {});
  if (!res.ok) {
    const err = await errorFromResponse(res, provider);
    if (!effort || !refusesEffort(res.status, err.message)) throw err;
    effort = "";
    res = await post({});
    if (!res.ok) throw await errorFromResponse(res, provider);
  }
  const usage = provider === "groq" && groqUsage(res.headers);
  if (usage) yield { type: "usage", usage };
  if (effort) yield { type: "meta", effort };
  let finish = null;
  let done = false;
  let count = 0; // for services that send whole tool calls without numbering them
  for await (const { data } of readSSE(res.body)) {
    if (data === "[DONE]") {
      done = true;
      break;
    }
    let ev;
    try {
      ev = [JSON.parse(data)].flat()[0]; // Gemini sends its errors in a list
    } catch {
      continue;
    }
    // Some providers report errors (including rate limits) inside the stream.
    if (ev?.error) throw errorInReply(typeof ev.error === "string" ? { message: ev.error } : ev.error, provider);
    const choice = ev?.choices?.[0];
    if (!choice) continue;
    const d = choice.delta || {};
    if (d.content) yield { type: "text", text: d.content };
    for (const tc of d.tool_calls || []) {
      yield {
        type: "tool",
        index: tc.index ?? (tc.id ? count++ : Math.max(0, count - 1)),
        id: tc.id,
        name: tc.function?.name,
        arguments: tc.function?.arguments,
        ...(tc.extra_content ? { extra: tc.extra_content } : {}),
      };
    }
    if (choice.finish_reason) finish = choice.finish_reason;
  }
  // Z.ai ends a broken reply this way instead of sending an error.
  if (finish === "network_error" || (!finish && !done)) {
    throw new ProviderError("transient", "The reply was cut off.", { provider });
  }
  yield { type: "finish", reason: finish || "stop" };
}
