import { nextUtcDay } from "./usage.js";

// Every provider turns its failures into a ProviderError with one of these kinds,
// so the router can decide what to do without knowing provider details.
//   limit     - the account or model is out of usage (offer the free fallback)
//   auth      - credentials missing, expired or revoked (ask to reconnect)
//   transient - temporary outage; try again later, keep credentials
//   gone      - the service no longer offers this model; use another one
//   rejected  - the request itself was refused; don't resend it unchanged
//   other     - anything else
export class ProviderError extends Error {
  constructor(kind, message, { provider, status, code, cause } = {}) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = "ProviderError";
    this.kind = kind;
    this.provider = provider;
    this.status = status;
    this.code = code;
  }
}

export function kindFromStatus(status) {
  if (status === 429 || status === 402) return "limit";
  if (status === 401 || status === 403) return "auth";
  if (status >= 500) return "transient";
  if (status >= 400) return "rejected";
  return "other";
}

const NAMES = { openai: "ChatGPT", gemini: "Gemini", zai: "GLM", groq: "Groq", openrouter: "OpenRouter", local: "The model on this computer", online: "The free online model" };

// Node says only "fetch failed" when there is no connection, and "terminated" when it drops.
export const isOffline = (e) => /^(fetch failed|terminated|network error)$/i.test(e?.message || "");
export const plainMessage = (e) => (isOffline(e) ? "Couldn't reach the service. Check your internet connection and try again." : e.message);

// Z.ai answers "too busy" and "one question at a time" like a used-up limit (429), but both
// pass within a minute. Groq uses 498 when it is full.
export const isBusy = (status, code) => status === 498 || ["1302", "1305"].includes(String(code));

// Codes services use inside a reply that has already started, where there is no HTTP status.
// Z.ai's 13xx codes are its plan and usage limits (https://docs.z.ai/api-reference/api-code).
const LIMIT_CODE = /^(rate_limit_exceeded|rate_limit_error|usage_limit\w*|insufficient_quota|billing_error|billing_hard_limit_reached|quota_exceeded|resource_exhausted|1113|13(08|09|10|1[1-9]|2[01]))$/i;
const BUSY_CODE = /^(server_error|internal_error|internal_server_error|api_error|overloaded_error|overloaded|timeout_error|service_unavailable|unavailable|internal|network_error)$/i;

export function kindFromCode(code, status) {
  const http = [status, Number(code)].find((n) => n >= 400 && n < 600);
  if (isBusy(http, code)) return "transient";
  if (LIMIT_CODE.test(code || "")) return "limit";
  if (BUSY_CODE.test(code || "")) return "transient";
  return http ? kindFromStatus(http) : "other";
}

// Gemini answers a wrong or revoked key with 400 instead of 401.
const GEMINI_KEY = /valid api key|invalid auth key|api[ _]key (not valid|not found|expired|invalid)/i;

// Read an error body (JSON or text) from a failed fetch response.
export async function errorFromResponse(res, provider) {
  let text = "";
  try {
    text = await res.text();
  } catch {}
  const name = NAMES[provider] || "The service";
  // Web pages and unknown JSON are never shown: they mean nothing to the reader.
  let detail; // the service's own error, for limits
  let message = `${name} ${res.status >= 500 ? "isn't answering right now" : "refused the request"} (error ${res.status}).`;
  if (text.trim() && !/^\s*[<{[]/.test(text)) message = text.trim().slice(0, 500);
  let code;
  try {
    const body = JSON.parse(text);
    const err = Array.isArray(body) ? body[0]?.error : body.error;
    if (typeof err === "string") {
      // Sign-in servers and Ollama send { "error": "invalid_grant" } or { "error": "some sentence" }.
      message = body.error_description || err;
      if (!/\s/.test(err)) code = err;
    } else if (err) {
      detail = err;
      message = err.message || message;
      code = err.code || err.status || err.type;
    } else if (typeof body.detail === "string") {
      message = body.detail; // OpenAI, before a reply starts
    }
  } catch {}
  let kind = isBusy(res.status, code) ? "transient" : kindFromStatus(res.status);
  if (provider === "gemini" && res.status === 400 && GEMINI_KEY.test(message)) kind = "auth";
  if (kind === "auth" && res.status !== 403) message = `${name} no longer accepts your ${provider === "openai" ? "sign-in" : "key"}. Connect it again.`;
  const err = new ProviderError(kind, message, {
    provider,
    status: res.status,
    code,
  });
  if (provider === "openrouter" && res.status === 429) aboutOpenRouter(err, detail, res.headers);
  return aboutLimit(err, res.headers?.get?.("retry-after"));
}

// OpenRouter counts free requests for the whole account, 20 a minute and 50 or 1,000 a day, so
// when they are used up no other free model there will answer either (err.wholeAccount). The
// company running one model can also be too busy, which says nothing about the other models.
// https://openrouter.ai/docs/api/reference/limits
function aboutOpenRouter(err, detail, headers, now = Date.now()) {
  const { metadata = {} } = detail || {};
  const own = Object.fromEntries(Object.entries(metadata.headers || {}).map(([k, v]) => [k.toLowerCase(), v]));
  const header = (name) => own[name] ?? headers?.get?.(name);
  const daily = /free-models-per-day/i.test(err.message);
  const minute = /free-models-per-min/i.test(err.message);
  if (daily || minute || header("x-ratelimit-limit") != null) {
    err.wholeAccount = true;
    // Its documentation doesn't say if this is in seconds or milliseconds, but the size does.
    const n = Number(header("x-ratelimit-reset"));
    const at = n > 1e12 ? n : n > 1e9 ? n * 1000 : 0;
    if (at > now && at - now <= 86_400_000) err.resetsAt = at;
    else if (daily) err.resetsAt = nextUtcDay(now);
    else if (minute) err.resetsAt = now + 60_000;
    err.message = daily ? "Today's free requests on OpenRouter are used up." : "OpenRouter's limit for free requests is reached for now.";
  } else if (metadata.provider_code || /upstream|provider returned error/i.test(err.message)) {
    err.kind = "transient";
    err.message = "This free model has too many users right now.";
  }
}

// An error a service sends inside a reply that has already started.
export function errorInReply({ code, status_code, message, type, metadata } = {}, provider) {
  let kind = kindFromCode(code, status_code);
  if (kind === "other") kind = kindFromCode(type);
  const status = [status_code, Number(code)].find((n) => n >= 400 && n < 600);
  const err = new ProviderError(kind, message || `${NAMES[provider] || "The service"} stopped before the reply was finished.`, { provider, status, code });
  if (provider === "openrouter" && kind === "limit" && status === 429) aboutOpenRouter(err, { metadata });
  return aboutLimit(err);
}

// Says a used-up limit in plain words, and notes when it is over if the service told us.
function aboutLimit(err, retryAfter) {
  const { message, provider } = err;
  // A Retry-After header gives seconds. Gemini and Groq also put the time in the message:
  // "Please retry in 34.07s." and "Please try again in 10m48.5s."
  const said = err.kind === "limit" && /(?:retry|try again) in (?:(\d+)h)?(?:(\d+)m(?!s))?(?:([\d.]+)s)?/i.exec(message);
  const wait = Number(retryAfter) > 0 ? Number(retryAfter) : said ? Number(said[1] || 0) * 3600 + Number(said[2] || 0) * 60 + Number(said[3] || 0) : 0;
  // Google's own text is a page of quota names. "limit: 0" means the key's plan has none of
  // this model at all, which is what Neon and Carbon answer without billing. Waiting won't help.
  if (provider === "gemini" && err.kind === "limit" && /quota/i.test(message)) {
    if (/\blimit: 0\b/.test(message)) {
      err.message = "This Gemini model needs a key with billing turned on in Google AI Studio. Gemini 4 Hydrogen and the Flash models are free.";
      return err;
    }
    err.message = "Gemini's usage limit for this model is reached for now.";
  }
  // Groq's text names the account's internal number and token counts.
  if (provider === "groq" && err.kind === "limit") err.message = "Groq's usage limit for this model is reached for now.";
  if (wait > 0 && wait < 86_400 && !err.wholeAccount) err.resetsAt = Date.now() + wait * 1000;
  return err;
}
