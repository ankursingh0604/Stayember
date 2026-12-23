// Every provider turns its failures into a ProviderError with one of these kinds,
// so the router can decide what to do without knowing provider details.
//   limit     - the account or model is out of usage (offer the free fallback)
//   auth      - credentials missing, expired or revoked (ask to reconnect)
//   transient - temporary outage; try again later, keep credentials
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
  // Google's own text is a page of quota names. "limit: 0" means the key's plan has none of
  // this model at all, which is what Neon and Carbon answer without billing. Waiting won't help.
  if (provider === "gemini" && res.status === 429 && /quota/i.test(message)) {
    if (/\blimit: 0\b/.test(message)) {
      err.message = "This Gemini model needs a key with billing turned on in Google AI Studio. Gemini 4 Hydrogen and the Flash models are free.";
      return err;
    }
    err.message = "Gemini's usage limit for this model is reached for now.";
  }
  // A Retry-After header (seconds) tells us exactly when to try this model again.
  const retry = Number(res.headers?.get?.("retry-after"));
  // Gemini puts the same thing in the message instead: "Please retry in 34.07s."
  const inText = res.status === 429 ? Number(/retry in ([\d.]+)s\b/i.exec(message)?.[1]) : 0;
  const wait = retry > 0 ? retry : inText;
  if (wait > 0 && wait < 86_400) err.resetsAt = Date.now() + wait * 1000;
  return err;
}
