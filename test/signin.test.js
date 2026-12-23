// What a person reads when connecting goes wrong, through the real server and the real
// provider code. Only the services' answers are stand-ins; the ones marked "real" were
// copied from what the live service sent back to a wrong key or code in December 2026.
import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { createApp } from "../src/server.js";
import { tmpStore } from "./helpers.js";

const realFetch = globalThis.fetch;
let service; // (url, init) => Response
globalThis.fetch = async (url, init) => (String(url).startsWith("http://127.0.0.1") ? realFetch(url, init) : service(String(url), init));
const reply = (body, status = 200) => () => new Response(typeof body === "string" ? body : JSON.stringify(body), { status });
const offline = () => {
  throw new TypeError("fetch failed");
};
const WEB_PAGE = "<html><body><h1>502 Bad Gateway</h1></body></html>";
const RAW = /[{}<>]|fetch failed|terminated|invalid_grant|undefined|JSON|JWKS|nonce/;

async function start(t, edit) {
  const store = tmpStore();
  if (edit) store.update(edit);
  const app = createApp({ store, port: 0, autoStartTasks: false });
  const base = `http://127.0.0.1:${await app.listen(0)}`;
  t.after(() => app.close());
  const post = async (p, body = {}) => {
    const r = await realFetch(base + p, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    return { status: r.status, body: await r.json() };
  };
  const visit = async (p) => {
    const r = await realFetch(base + p, { redirect: "manual" });
    const to = r.headers.get("location");
    if (!to) return (await r.text()).replace(/<script[^]*/, "").replace(/<[^>]+>/g, " ").replace(/&#(\d+);/g, (_, n) => String.fromCharCode(n));
    return new URL(to, base);
  };
  return { store, base, post, visit };
}

const { publicKey, privateKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
function idToken(nonce, extra = {}) {
  const part = (x) => Buffer.from(JSON.stringify(x)).toString("base64url");
  const body = `${part({ alg: "RS256", kid: "k" })}.${part({ iss: "https://auth.openai.com", aud: "oaiapp_1", sub: "s", nonce, exp: Date.now() / 1000 + 900, ...extra })}`;
  return `${body}.${crypto.sign("RSA-SHA256", Buffer.from(body), privateKey).toString("base64url")}`;
}
const tokens = (nonce, extra) => ({ access_token: "a", refresh_token: "r", expires_in: 3600, scope: "openid chatgpt.tokens.use.direct", id_token: idToken(nonce, extra) });

test("every way a ChatGPT sign-in can fail ends in a plain sentence", async (t) => {
  const cases = [
    ["no internet", offline, /internet connection/],
    ["a web page instead of an answer", reply(WEB_PAGE, 502), /isn't answering/],
    ["success that isn't JSON", reply(WEB_PAGE), /came back incomplete/],
    ["blocked region", reply({ detail: "Unsupported" }, 403), /Press Connect/],
    ["no ID token", reply({ access_token: "a" }), /came back incomplete/],
    ["wrong nonce", () => reply(tokens("other"))(), /came back incomplete/],
    ["computer clock wrong", (nonce) => reply(tokens(nonce, { exp: 1 }))(), /clock/],
  ];
  for (const [name, answer, want] of cases) {
    const s = await start(t);
    const page = new URL((await s.post("/api/connect/openai")).body.url);
    service = (url) => {
      if (url.includes("openid-configuration")) return reply({ jwks_uri: "https://keys.test/" })();
      if (url === "https://keys.test/") return reply({ keys: [{ ...publicKey.export({ format: "jwk" }), kid: "k" }] })();
      return answer(page.searchParams.get("nonce"));
    };
    const end = await s.visit(`/auth/callback?code=c&client_id=oaiapp_1&state=${page.searchParams.get("state")}`);
    const message = end.searchParams.get("signin_error");
    assert.match(message, want, name);
    assert.doesNotMatch(message, RAW, name);
  }
});

test("reloading the page after a ChatGPT sign-in doesn't show an error; an unknown link does", async (t) => {
  const s = await start(t);
  assert.match((await s.visit("/auth/callback?code=c&state=x")).searchParams.get("signin_error"), /expired or was already used/);
  s.store.update((x) => (x.accounts.openai = { client_id: "c", saved_at: Date.now() }));
  assert.equal((await s.visit("/auth/callback?code=c&state=x")).search, "?connected=openai");
});

test("a ChatGPT registration that OpenAI's page refuses doesn't block Connect for good", async (t) => {
  const s = await start(t, (x) => (x.openaiClientId = "oaiapp_old"));
  const clientId = async () => new URL((await s.post("/api/connect/openai")).body.url).searchParams.get("client_id");
  assert.equal(await clientId(), "oaiapp_old");
  assert.equal(await clientId(), "dynamic_agent_client"); // the first try never came back
});

test("OpenRouter: refused, denied, reused and offline each say what to do", async (t) => {
  const cases = [
    ["used code (real)", reply({ error: { message: "Invalid code", code: 400 } }, 400), { code: "c" }, /didn't accept the approval/],
    ["denied", offline, { error: "access_denied" }, /wasn't approved/],
    ["after a restart", offline, { code: "c", state: "gone" }, /expired or was already used/],
    ["no internet", offline, { code: "c" }, /internet connection/],
    ["web page", reply(WEB_PAGE, 502), { code: "c" }, /isn't answering/],
  ];
  for (const [name, answer, query, want] of cases) {
    const s = await start(t);
    service = answer;
    const { url } = (await s.post("/api/connect/openrouter", { popup: true })).body;
    const state = new URL(new URL(url).searchParams.get("callback_url")).searchParams.get("state");
    const page = await s.visit(`/auth/openrouter?${new URLSearchParams({ state, ...query })}`);
    assert.match(page, want, name);
    assert.doesNotMatch(page, RAW, name);
  }
});

test("wrong keys, busy services and refusals are told apart", async (t) => {
  const google = (message, status = 400) => reply([{ error: { code: status, message, status: "INVALID_ARGUMENT" } }], status);
  const wrong = /key didn't work/;
  const cases = [
    ["gemini", google("Please pass a valid API key"), wrong], // real
    ["gemini", google("Invalid Auth key."), wrong], // real, for the newer AQ. keys
    ["gemini", google("Your API key was reported as leaked. Please use another API key.", 403), /leaked/],
    ["gemini", google("User location is not supported for the API use."), /location/],
    ["gemini", reply(WEB_PAGE, 502), /isn't answering/],
    ["groq", reply({ error: { message: "Invalid API Key", code: "invalid_api_key" } }, 401), wrong],
    ["groq", reply(WEB_PAGE, 403), /refused/],
    ["zai", reply({ error: { code: "1000", message: "Authentication Failed" } }, 401), wrong],
    ["zai", reply({ error: { code: "1305", message: "overloaded" } }, 429), null], // busy proves the key works
    ["zai", offline, /internet connection/],
  ];
  for (const [provider, answer, want] of cases) {
    const s = await start(t);
    service = answer;
    const r = await s.post("/api/free/connect", { provider, key: "k".repeat(20) });
    if (!want) assert.equal(r.status, 200, r.body.error);
    else {
      assert.match(r.body.error, want);
      assert.doesNotMatch(r.body.error, RAW);
    }
  }
  const s = await start(t);
  service = reply({ error: { message: "User not found.", code: 401 } }, 401); // real
  assert.match((await s.post("/api/connect/key", { provider: "openrouter", key: "sk-or-x" })).body.error, wrong);
  service = offline;
  assert.match((await s.post("/api/connect/key", { provider: "openrouter", key: "sk-or-x" })).body.error, /internet connection/);
});

test("while working: a revoked Gemini key asks for a new one, and a busy GLM rests only briefly", async (t) => {
  const run = async (provider, model, answer) => {
    const s = await start(t, (x) => {
      x.accounts[provider] = { key: "k", free: true, models: [{ id: model, name: model }] };
      x.primary = { provider, model };
    });
    service = answer;
    const res = await realFetch(`${s.base}/api/chat`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ text: "hi" }) });
    const last = JSON.parse((await res.text()).trim().split("\n").at(-1));
    return { message: last.message, why: s.store.state.coolReasons[provider], rest: s.store.state.cooldowns[provider] - Date.now() };
  };
  const gemini = await run("gemini", "gemini-3.8-flash", reply([{ error: { code: 400, message: "Invalid Auth key." } }], 400));
  assert.equal(gemini.why, "auth");
  assert.match(gemini.message, /Gemini no longer accepts your key/);
  const glm = await run("zai", "glm-4.7-flash", reply({ error: { code: "1305", message: "overloaded" } }, 429));
  assert.equal(glm.why, "transient");
  assert.ok(glm.rest < 3 * 60_000);
});
