// ChatGPT plan usage through OpenAI's "Sign in with ChatGPT" (open-source / local app flow).
// Docs: https://developers.openai.com/siwc/token-sharing-open-source
//
// Flow: authorize (PKCE, loopback redirect on 127.0.0.1) -> code exchange -> ID token
// check -> Responses API calls with the OAuth access token. Usage counts against the
// user's own ChatGPT plan limits.
import crypto from "node:crypto";
import { ProviderError, errorFromResponse, isOffline, kindFromStatus } from "../errors.js";
import { readSSE } from "../sse.js";
import { asSent, cleanLevels, refusesEffort } from "../effort.js";

export const ISSUER = "https://auth.openai.com";
export const AUTHORIZE_URL = `${ISSUER}/api/accounts/authorize`;
export const TOKEN_URL = `${ISSUER}/api/accounts/oauth/token`;
export const RESOURCE = "https://api.openai.com/v1";
export const SCOPES = "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct";
const FIRST_TIME_CLIENT = "dynamic_agent_client";
const APP_NAME = "Stayember";
// https://help.openai.com/en/articles/20001542-using-your-chatgpt-plan-in-other-apps-and-sites
const NEEDS_PLAN = "It only works with a ChatGPT Plus or Pro plan.";

const b64url = (buf) => Buffer.from(buf).toString("base64url");

// Structured Responses error codes -> what the app should do.
const CODE_KINDS = {
  subscription_sharing_usage_limit_exceeded: "limit",
  subscription_sharing_usage_unavailable: "transient",
  subscription_sharing_user_unavailable: "transient",
  subscription_sharing_invalid_user: "auth",
  subscription_sharing_user_not_eligible: "rejected",
  subscription_sharing_unsupported_capability: "rejected",
  subscription_sharing_route_not_supported: "rejected",
  chatpass_v2_scope_not_authorized: "rejected",
  chatpass_v2_invalid_authorization_context: "rejected",
};

const FRIENDLY = {
  subscription_sharing_invalid_user: "ChatGPT no longer accepts your sign-in. Connect it again.",
  subscription_sharing_usage_unavailable: "ChatGPT isn't answering right now.",
  subscription_sharing_user_unavailable: "ChatGPT isn't answering right now.",
  subscription_sharing_usage_limit_exceeded:
    "Your ChatGPT plan limit for this app is used up. You can check it in ChatGPT's usage settings.",
  subscription_sharing_user_not_eligible:
    "OpenAI says this ChatGPT account can't be used in other apps. It needs a Plus or Pro plan, and a work account may be blocked.",
};

export function errorForCode(code, message, status) {
  const kind = CODE_KINDS[code] || (status ? kindFromStatus(status) : "other");
  return new ProviderError(kind, FRIENDLY[code] || message || code || "ChatGPT request failed", {
    provider: "openai",
    status,
    code,
  });
}

// Step 1: build the authorize URL. Keep `pending` in memory until the callback arrives.
export function createAuthorization({ hostId, redirectUri, savedClientId, loginHint, idTokenHint }) {
  const verifier = b64url(crypto.randomBytes(32));
  const pending = {
    state: b64url(crypto.randomBytes(16)),
    nonce: b64url(crypto.randomBytes(16)),
    verifier,
    redirectUri,
    clientId: savedClientId || null,
    createdAt: Date.now(),
  };
  const params = new URLSearchParams({
    client_id: savedClientId || FIRST_TIME_CLIENT,
    ext_agent_host_id: hostId,
    response_type: "code",
    redirect_uri: redirectUri,
    scope: SCOPES,
    resource: RESOURCE,
    state: pending.state,
    nonce: pending.nonce,
    code_challenge_method: "S256",
    code_challenge: b64url(crypto.createHash("sha256").update(verifier).digest()),
  });
  if (!savedClientId) params.set("agent_name_hint", APP_NAME);
  if (loginHint) params.set("login_hint", loginHint);
  if (idTokenHint) params.set("id_token_hint", idTokenHint);
  return { url: `${AUTHORIZE_URL}?${params}`, pending };
}

// ID token check: signature (JWKS), issuer, audience, expiry, nonce.
let jwksCache = null;
async function getJwks(fetchImpl) {
  if (jwksCache && Date.now() - jwksCache.at < 3600_000) return jwksCache.keys;
  const disc = await fetchImpl(`${ISSUER}/.well-known/openid-configuration`);
  if (!disc.ok) throw new Error(`Could not load OpenAI sign-in configuration (${disc.status})`);
  const { jwks_uri } = await disc.json();
  const res = await fetchImpl(jwks_uri);
  if (!res.ok) throw new Error(`Could not load OpenAI signing keys (${res.status})`);
  const { keys } = await res.json();
  jwksCache = { keys, at: Date.now() };
  return keys;
}

export function decodeJwt(token) {
  const [h, p, s] = token.split(".");
  if (!s) throw new Error("Malformed ID token");
  return {
    header: JSON.parse(Buffer.from(h, "base64url").toString()),
    payload: JSON.parse(Buffer.from(p, "base64url").toString()),
    signingInput: `${h}.${p}`,
    signature: Buffer.from(s, "base64url"),
  };
}

export async function verifyIdToken(idToken, { clientId, nonce, fetchImpl = fetch, keys }) {
  const { header, payload, signingInput, signature } = decodeJwt(idToken);
  const jwks = keys || (await getJwks(fetchImpl));
  const jwk = jwks.find((k) => k.kid === header.kid) || (jwks.length === 1 ? jwks[0] : null);
  if (!jwk) throw new Error("ID token signed with an unknown key");
  const algs = { RS256: "RSA-SHA256", RS384: "RSA-SHA384", RS512: "RSA-SHA512" };
  if (!algs[header.alg]) throw new Error(`Unsupported ID token algorithm ${header.alg}`);
  const ok = crypto.verify(
    algs[header.alg],
    Buffer.from(signingInput),
    crypto.createPublicKey({ key: jwk, format: "jwk" }),
    signature,
  );
  if (!ok) throw new Error("ID token signature is invalid");
  if (payload.iss !== ISSUER) throw new Error("ID token issuer mismatch");
  const aud = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
  if (!aud.includes(clientId)) throw new Error("ID token audience mismatch");
  if (typeof payload.exp !== "number" || payload.exp * 1000 < Date.now() - 60_000) {
    throw new Error("ID token expired");
  }
  if (nonce && payload.nonce !== nonce) throw new Error("ID token nonce mismatch");
  return payload;
}

// The reader gets a plain sentence; the exact reason stays in `cause`.
function incomplete(reason) {
  const text = /expired/.test(reason) ? "The sign-in looked out of date. Check that this computer's clock is right, then press Connect again." : "ChatGPT's sign-in came back incomplete. Press Connect to try again.";
  return new ProviderError("other", text, { provider: "openai", cause: reason });
}

// Step 2: callback -> exchange the code and build the stored credential record.
export async function completeAuthorization(query, pending, { hostId, fetchImpl = fetch, keys } = {}) {
  if (!pending || query.state !== pending.state) throw new Error("This sign-in link has expired or was already used. Press Connect to try again.");
  if (query.error) {
    throw new Error(query.error === "access_denied" ? `Sign-in was cancelled. ${NEEDS_PLAN}` : `ChatGPT sign-in failed (${String(query.error).slice(0, 60)}). Press Connect to try again.`);
  }
  if (!query.code) throw incomplete("no code");
  if (pending.clientId && query.client_id && query.client_id !== pending.clientId) {
    throw incomplete("different client id");
  }
  const clientId = pending.clientId || query.client_id;
  if (!clientId) throw incomplete("no client id");

  const res = await fetchImpl(TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      client_id: clientId,
      code: query.code,
      code_verifier: pending.verifier,
      redirect_uri: pending.redirectUri,
      resource: RESOURCE,
    }),
  });
  if (!res.ok) {
    const err = await errorFromResponse(res, "openai");
    // OpenAI gives no reason here, but accounts on the Free plan end up with this answer.
    if (err.code === "invalid_grant") err.message = `ChatGPT didn't accept the sign-in. ${NEEDS_PLAN} If you have one, press Connect to try again.`;
    else if (res.status >= 500 || res.status === 429) err.message = "ChatGPT's sign-in isn't answering right now. Try again in a minute.";
    else err.message = `ChatGPT sign-in failed (${err.code || res.status}). Press Connect to try again.`;
    throw err;
  }
  let tokens;
  let claims;
  try {
    tokens = await res.json();
    claims = await verifyIdToken(tokens.id_token || "", { clientId, nonce: pending.nonce, fetchImpl, keys });
  } catch (e) {
    throw isOffline(e) ? e : incomplete(e.message);
  }
  const scopes = (tokens.scope || "").split(/\s+/).filter(Boolean);
  if (!scopes.includes("chatgpt.tokens.use.direct")) {
    throw new Error(`ChatGPT plan use was not allowed. ${NEEDS_PLAN} If you have one, sign in again and allow "Use your ChatGPT plan".`);
  }
  return recordFromTokens(tokens, { clientId, hostId, claims });
}

function recordFromTokens(tokens, { clientId, hostId, claims, previous }) {
  return {
    email: claims?.email ?? previous?.email ?? null,
    issuer: ISSUER,
    subject: claims?.sub ?? previous?.subject ?? null,
    client_id: clientId,
    ext_agent_host_id: hostId ?? previous?.ext_agent_host_id,
    id_token: tokens.id_token ?? previous?.id_token ?? null,
    access_token: tokens.access_token,
    refresh_token: tokens.refresh_token ?? previous?.refresh_token,
    token_type: tokens.token_type || "Bearer",
    expires_in: tokens.expires_in,
    expires_at: Date.now() + (tokens.expires_in || 3600) * 1000,
    scopes: (tokens.scope || previous?.scopes?.join(" ") || "").split(/\s+/).filter(Boolean),
    saved_at: Date.now(),
  };
}

const TERMINAL_REFRESH = new Set([
  "invalid_grant",
  "invalid_refresh_token",
  "token_expired",
  "refresh_token_expired",
  "refresh_token_invalidated",
  "refresh_token_reused",
]);

// One refresh at a time: refresh tokens rotate, so two parallel refreshes would race.
let refreshing = null;

export async function freshAccount(account, { save, fetchImpl = fetch } = {}) {
  if (!account) throw new ProviderError("auth", "ChatGPT is not connected.", { provider: "openai" });
  if (account.expires_at - Date.now() > 120_000) return account;
  if (refreshing) return refreshing;
  refreshing = (async () => {
    const res = await fetchImpl(TOKEN_URL, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        client_id: account.client_id,
        refresh_token: account.refresh_token,
        resource: RESOURCE,
      }),
    });
    if (!res.ok) {
      const err = await errorFromResponse(res, "openai");
      if (TERMINAL_REFRESH.has(err.code)) {
        throw new ProviderError("auth", "Your ChatGPT sign-in has ended. Sign in again.", {
          provider: "openai",
          code: err.code,
        });
      }
      if (err.code === "invalid_client") {
        throw new ProviderError("rejected", "This app's ChatGPT registration is invalid.", {
          provider: "openai",
          code: err.code,
        });
      }
      throw err;
    }
    const tokens = await res.json();
    const next = recordFromTokens(tokens, { clientId: account.client_id, previous: account });
    save?.(next);
    return next;
  })();
  try {
    return await refreshing;
  } finally {
    refreshing = null;
  }
}

export async function listModels(account, { fetchImpl = fetch } = {}) {
  const res = await fetchImpl(`${RESOURCE}/models`, {
    headers: { Authorization: `Bearer ${account.access_token}` },
  });
  if (!res.ok) throw await errorFromResponse(res, "openai");
  const body = await res.json();
  return (body.models || [])
    .filter((m) => m.visibility === "list")
    .map((m) => ({
      id: m.slug,
      name: m.display_name || m.slug,
      ...(Array.isArray(m.supported_reasoning_levels) ? { levels: cleanLevels(m.supported_reasoning_levels.map((l) => l?.effort)) } : {}),
    }));
}

// Convert internal (chat-completions style) messages to Responses API input.
// System messages become `instructions`, since system items are rejected on this route.
export function toResponsesRequest(messages, tools, toolChoice) {
  const instructions = [];
  const input = [];
  for (const m of messages) {
    if (m.role === "system") {
      instructions.push(textOf(m.content));
    } else if (m.role === "user") {
      const pictures = Array.isArray(m.content) ? m.content.filter((p) => p.type === "image_url") : [];
      const text = textOf(m.content);
      input.push({
        role: "user",
        content: pictures.length ? [{ type: "input_text", text }, ...pictures.map((p) => ({ type: "input_image", image_url: p.image_url.url, detail: "auto" }))] : text,
      });
    } else if (m.role === "assistant") {
      const text = textOf(m.content);
      if (text) input.push({ role: "assistant", content: text });
      for (const tc of m.tool_calls || []) {
        input.push({ type: "function_call", call_id: tc.id, name: tc.function.name, arguments: tc.function.arguments || "{}" });
      }
    } else if (m.role === "tool") {
      input.push({ type: "function_call_output", call_id: m.tool_call_id, output: textOf(m.content) });
    }
  }
  const req = { input };
  if (instructions.length) req.instructions = instructions.join("\n\n");
  if (tools?.length) {
    req.tools = tools.map((t) => ({
      type: "function",
      name: t.function.name,
      description: t.function.description,
      parameters: t.function.parameters || { type: "object", properties: {} },
    }));
    if (typeof toolChoice === "string") req.tool_choice = toolChoice;
    else if (toolChoice?.function?.name) req.tool_choice = { type: "function", name: toolChoice.function.name };
  }
  return req;
}

export function textOf(content) {
  if (content == null) return "";
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.map((p) => (typeof p === "string" ? p : p.text || "")).join("");
  return String(content);
}

export async function* stream(account, { model, messages, tools, toolChoice }, { fetchImpl = fetch, signal } = {}) {
  const post = (extra) =>
    fetchImpl(`${RESOURCE}/responses`, {
      method: "POST",
      signal,
      headers: { Authorization: `Bearer ${account.access_token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ model, ...toResponsesRequest(messages, tools, toolChoice), ...extra, store: false, stream: true }),
    });
  let { effort } = account;
  let res = await post(effort ? { reasoning: { effort: asSent(effort) } } : {});
  if (!res.ok) {
    let err = await errorFromResponse(res, "openai");
    if (effort && refusesEffort(res.status, err.message)) {
      effort = "";
      res = await post({});
      err = res.ok ? null : await errorFromResponse(res, "openai");
    }
    if (err) throw err.code ? errorForCode(err.code, err.message, err.status) : err;
  }
  if (effort) yield { type: "meta", effort };
  let completed = false;
  const toolIndex = new Map(); // output_index -> tool call index
  for await (const { data } of readSSE(res.body)) {
    if (data === "[DONE]") break;
    let ev;
    try {
      ev = JSON.parse(data);
    } catch {
      continue;
    }
    if (ev.type === "response.output_text.delta") {
      yield { type: "text", text: ev.delta };
    } else if (ev.type === "response.output_item.added" && ev.item?.type === "function_call") {
      const index = toolIndex.size;
      toolIndex.set(ev.output_index, index);
      yield { type: "tool", index, id: ev.item.call_id, name: ev.item.name, arguments: ev.item.arguments || "" };
    } else if (ev.type === "response.function_call_arguments.delta") {
      const index = toolIndex.get(ev.output_index);
      if (index !== undefined) yield { type: "tool", index, arguments: ev.delta };
    } else if (ev.type === "response.completed") {
      completed = true;
    } else if (ev.type === "response.failed") {
      const e = ev.response?.error || ev.error || {};
      throw errorForCode(e.code, e.message);
    } else if (ev.type === "response.incomplete") {
      const reason = ev.response?.incomplete_details?.reason;
      if (reason === "max_output_tokens") {
        completed = true;
        yield { type: "finish", reason: "length" };
        return;
      }
      throw new ProviderError("other", `ChatGPT stopped early${reason ? ` (${reason})` : ""}.`, { provider: "openai" });
    } else if (ev.type === "error") {
      throw errorForCode(ev.code || ev.error?.code, ev.message || ev.error?.message);
    }
  }
  if (!completed) {
    throw new ProviderError("transient", "ChatGPT's reply was cut off.", { provider: "openai" });
  }
  yield { type: "finish", reason: toolIndex.size ? "tool_calls" : "stop" };
}
