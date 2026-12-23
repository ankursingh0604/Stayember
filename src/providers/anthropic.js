// Claude through the user's own Anthropic API key (Claude.ai logins can't be used by
// other apps). Uses the official Anthropic SDK.
import Anthropic from "@anthropic-ai/sdk";
import { ProviderError, isOffline, kindFromCode } from "../errors.js";
import { LEVELS, SWITCH } from "../effort.js";

export const DEFAULT_MODEL = "claude-opus-5-5";
// Models that accept the server-side refusal fallback ("default" routing).
const SERVER_FALLBACK_MODELS = new Set([
  "claude-fable-5-2",
  "claude-fable-5-1",
  "claude-opus-5-5",
  "claude-opus-5",
  "claude-sonnet-5-5",
]);

const clients = new Map();
function clientFor(key, makeClient) {
  if (makeClient) return makeClient(key);
  if (!clients.has(key)) clients.set(key, new Anthropic({ apiKey: key, maxRetries: 0 })); // the engine decides: the next model takes over at once
  return clients.get(key);
}

export function toProviderError(error) {
  // An error in the middle of a reply has a type but no status.
  const opts = { provider: "anthropic", status: error?.status, code: error?.type || undefined };
  if (error instanceof Anthropic.RateLimitError || error?.type === "rate_limit_error") {
    const err = new ProviderError("limit", "Your Anthropic API rate limit was reached.", opts);
    const wait = Number(error.status && error.headers?.get?.("retry-after"));
    if (wait > 0 && wait < 86_400) err.resetsAt = Date.now() + wait * 1000;
    return err;
  }
  if (error instanceof Anthropic.PaymentRequiredError || error?.type === "billing_error") {
    return new ProviderError("limit", "Your Anthropic account is out of credit.", opts);
  }
  if (error instanceof Anthropic.AuthenticationError || error instanceof Anthropic.PermissionDeniedError) {
    return new ProviderError("auth", "Your Anthropic API key was not accepted. Check it and connect again.", opts);
  }
  if (error instanceof Anthropic.BadRequestError) {
    // An empty prepaid balance comes back as a 400 with no dedicated error type,
    // so the message is the only signal that the account is out of credit.
    if (/credit balance/i.test(error.message)) {
      return new ProviderError("limit", "Your Anthropic credit balance is used up.", opts);
    }
    // A spending limit the user set in the Claude Console is a 400 as well.
    if (/usage limits/i.test(error.message)) {
      return new ProviderError("limit", "The spending limit set for your Anthropic API key is reached.", opts);
    }
    return new ProviderError("rejected", error.message, opts);
  }
  if (error instanceof Anthropic.InternalServerError || error instanceof Anthropic.APIConnectionError || kindFromCode(error?.type) === "transient") {
    return new ProviderError("transient", "Claude is unavailable right now. Try again shortly.", opts);
  }
  if (error instanceof Anthropic.APIError) {
    return new ProviderError(error.status >= 500 ? "transient" : "other", error.apiMessage || error.message, opts);
  }
  if (isOffline(error) || error instanceof Anthropic.AnthropicError) return new ProviderError("transient", "Claude's reply was cut off.", opts);
  return error instanceof ProviderError ? error : new ProviderError("other", String(error?.message || error), opts);
}

export async function listModels(account, { makeClient } = {}) {
  try {
    const client = clientFor(account.key, makeClient);
    const models = [];
    for await (const m of client.models.list()) {
      const can = m.capabilities?.effort;
      models.push({ id: m.id, name: m.display_name || m.id, levels: can?.supported ? LEVELS.filter((l) => can[l]?.supported) : m.capabilities?.thinking?.types?.enabled?.supported ? SWITCH : [] });
    }
    // Put the default model first.
    models.sort((a, b) => (b.id === DEFAULT_MODEL) - (a.id === DEFAULT_MODEL));
    return models;
  } catch (error) {
    throw toProviderError(error);
  }
}

const textOf = (c) =>
  c == null ? "" : typeof c === "string" ? c : Array.isArray(c) ? c.map((p) => (typeof p === "string" ? p : p.text || "")).join("") : String(c);

function parseArgs(raw) {
  try {
    const v = JSON.parse(raw || "{}");
    return v && typeof v === "object" ? v : {};
  } catch {
    return {};
  }
}

// Text and pictures of a message as Messages API blocks.
export function toBlocks(content) {
  if (!Array.isArray(content)) return content ? [{ type: "text", text: textOf(content) }] : [];
  return content.flatMap((p) => {
    if (p.type !== "image_url") return p.text || typeof p === "string" ? [{ type: "text", text: p.text || p }] : [];
    const url = p.image_url?.url || "";
    const m = /^data:([^;,]+);base64,(.+)$/s.exec(url);
    return [{ type: "image", source: m ? { type: "base64", media_type: m[1], data: m[2] } : { type: "url", url } }];
  });
}

// Internal (chat-completions style) messages -> Messages API request fields.
export function toMessagesRequest(messages, tools, toolChoice) {
  const system = [];
  const out = [];
  const push = (role, block) => {
    const last = out.at(-1);
    if (last?.role === role) last.content.push(block);
    else out.push({ role, content: [block] });
  };
  for (const m of messages) {
    if (m.role === "system") system.push(textOf(m.content));
    else if (m.role === "user") {
      for (const b of toBlocks(m.content)) push("user", b);
    } else if (m.role === "assistant") {
      const t = textOf(m.content);
      if (t) push("assistant", { type: "text", text: t });
      for (const tc of m.tool_calls || []) {
        push("assistant", { type: "tool_use", id: tc.id, name: tc.function.name, input: parseArgs(tc.function.arguments) });
      }
    } else if (m.role === "tool") {
      push("user", { type: "tool_result", tool_use_id: m.tool_call_id, content: textOf(m.content) });
    }
  }
  const req = { messages: out };
  if (system.length) req.system = system.join("\n\n");
  if (tools?.length) {
    req.tools = tools.map((t) => ({
      name: t.function.name,
      description: t.function.description || "",
      input_schema: t.function.parameters || { type: "object", properties: {} },
    }));
    // Forced tool choice is rejected by current models, so "required" becomes "auto".
    if (toolChoice === "none") req.tool_choice = { type: "none" };
  }
  return req;
}

// Older models think or don't, and refuse to go on after a tool call made while thinking
// unless they get that thinking back, which Stayember doesn't keep.
function effortFields(effort, messages) {
  if (!effort) return {};
  if (effort === "off") return { thinking: { type: "disabled" } };
  if (effort !== "on") return { output_config: { effort } };
  return messages.some((m) => m.tool_calls?.length) ? {} : { thinking: { type: "enabled", budget_tokens: 16_000 } };
}

const STOP = { tool_use: "tool_calls", max_tokens: "length" };

export async function* stream(account, { model, messages, tools, toolChoice }, { makeClient, signal } = {}) {
  const client = clientFor(account.key, makeClient);
  const params = { model: model || DEFAULT_MODEL, max_tokens: 64000, ...toMessagesRequest(messages, tools, toolChoice), ...effortFields(account.effort, messages) };
  try {
    const s = SERVER_FALLBACK_MODELS.has(params.model)
      ? client.beta.messages.stream({ ...params, betas: ["server-side-fallback-2026-07-01"], fallbacks: "default" }, { signal })
      : client.messages.stream(params, { signal });
    let told = !params.output_config && !params.thinking;
    const toolIndex = new Map(); // content block index -> tool call index
    for await (const event of s) {
      if (!told) {
        told = true;
        yield { type: "meta", effort: account.effort };
      }
      if (event.type === "content_block_start" && event.content_block.type === "tool_use") {
        const index = toolIndex.size;
        toolIndex.set(event.index, index);
        yield { type: "tool", index, id: event.content_block.id, name: event.content_block.name, arguments: "" };
      } else if (event.type === "content_block_delta") {
        if (event.delta.type === "text_delta") yield { type: "text", text: event.delta.text };
        else if (event.delta.type === "input_json_delta" && toolIndex.has(event.index)) {
          yield { type: "tool", index: toolIndex.get(event.index), arguments: event.delta.partial_json };
        }
      }
    }
    const final = await s.finalMessage();
    if (final.stop_reason === "refusal") {
      throw new ProviderError("rejected", "Claude declined to answer this message.", { provider: "anthropic" });
    }
    yield { type: "finish", reason: STOP[final.stop_reason] || "stop" };
  } catch (error) {
    throw toProviderError(error);
  }
}
