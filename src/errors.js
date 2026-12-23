// Every provider turns its failures into a ProviderError with one of these kinds,
// so the router can decide what to do without knowing provider details.
//   limit     - the account or model is out of usage (offer the free fallback)
//   auth      - credentials missing, expired or revoked (ask to reconnect)
//   transient - temporary outage; try again later, keep credentials
//   rejected  - the request itself was refused; don't resend it unchanged
//   other     - anything else
export class ProviderError extends Error {
  constructor(kind, message, { provider, status, code } = {}) {
    super(message);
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

// Read an error body (JSON or text) from a failed fetch response.
export async function errorFromResponse(res, provider) {
  let text = "";
  try {
    text = await res.text();
  } catch {}
  let message = text.slice(0, 500) || res.statusText;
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
    }
  } catch {}
  const err = new ProviderError(kindFromStatus(res.status), message, {
    provider,
    status: res.status,
    code,
  });
  // A Retry-After header (seconds) tells us exactly when to try this model again.
  const retry = Number(res.headers?.get?.("retry-after"));
  // Gemini puts the same thing in the message instead: "Please retry in 34.07s."
  const inText = res.status === 429 ? Number(/retry in ([\d.]+)s\b/i.exec(message)?.[1]) : 0;
  const wait = retry > 0 ? retry : inText;
  if (wait > 0 && wait < 86_400) err.resetsAt = Date.now() + wait * 1000;
  return err;
}
