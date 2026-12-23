// Stayember local server. Serves the chat UI and the JSON API on 127.0.0.1 only.
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Store } from "./store.js";
import { Engine, MAX_MODELS, PROVIDER_NAMES, defaultProviders, targetLabel, mergeExact, continuationMessages, joinContinuation } from "./engine.js";
import { TaskRunner } from "./tasks.js";
import { ProviderError, plainMessage } from "./errors.js";
import { WorkRunner } from "./work/runner.js";
import { TOOLS, locate } from "./work/tools.js";
import { FileStore } from "./files/store.js";
import { FREE, checkFree } from "./providers/free.js";
import { EFFORTS } from "./providers/claudecode.js";
import { isLevel } from "./effort.js";
import { Namer } from "./names.js";
import { buildCatalog } from "./catalog.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC = path.join(HERE, "..", "public");
const TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".svg": "image/svg+xml", ".png": "image/png", ".ico": "image/x-icon" };

// Long chats (imported ones especially) can be bigger than a free model's context.
// Send the newest messages that fit in about 100k characters (roughly 25k tokens).
export function trimHistory(messages, maxChars = 100_000) {
  const out = [];
  const files = []; // files on messages that no longer fit stay with the chat
  let used = 0;
  let full = false;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    const len = m.content.length;
    if (full || (out.length && used + len > maxChars)) {
      full = true;
      files.unshift(...(m.files || []));
      continue;
    }
    out.unshift(out.length ? m : { ...m, content: m.content.slice(-maxChars) });
    used += len;
  }
  // Start on a user turn so every model accepts the history.
  while (out.length > 1 && out[0].role !== "user") out.shift();
  if (files.length) out[0] = { ...out[0], files: [...files, ...(out[0].files || [])] };
  return out;
}

export function createApp({ store = new Store(), providers = defaultProviders, checkFreeKey = checkFree, port = 3220, autoStartTasks = true, onShutdown = null } = {}) {
  const files = new FileStore(store.dir);
  const engine = new Engine(store, { providers, files });
  const tasks = new TaskRunner(store, engine, { autoStart: autoStartTasks });
  const work = new WorkRunner(store, engine, { files });
  const namer = new Namer({ store, engine, providers });
  const choices = new Map(); // terminal window -> what its user allowed without asking again
  const pendingSignIns = new Map(); // state -> pending OAuth data
  const justConnected = (at) => Date.now() - (at || 0) < 15 * 60_000;
  // Prepares a ChatGPT sign-in and returns the address of OpenAI's sign-in page.
  function startChatGPTSignIn({ retried = false } = {}) {
    const saved = store.state.accounts.openai;
    // OpenAI shows its own error page, and never comes back here, when a saved registration was
    // removed in ChatGPT's settings or belongs to another account. So if the last try with it
    // didn't come back, the next one registers again.
    const stuck = !saved && !retried && [...pendingSignIns.values()].some((v) => v.clientId && v.clientId === store.state.openaiClientId);
    if (stuck) store.update((s) => delete s.openaiClientId);
    const { url, pending } = providers.openai.createAuthorization({
      hostId: store.state.hostId,
      redirectUri: `http://127.0.0.1:${actualPort}/auth/callback`,
      savedClientId: saved?.client_id || store.state.openaiClientId,
      idTokenHint: saved?.id_token,
    });
    pending.retried = retried;
    for (const [k, v] of pendingSignIns) if (Date.now() - v.createdAt > 15 * 60_000) pendingSignIns.delete(k);
    pendingSignIns.set(pending.state, pending);
    return url;
  }
  let localSetup = { phase: store.state.accounts.local ? "done" : "idle" };
  let actualPort = port;
  // An earlier version saved the Claude account's email here. It isn't used.
  if (store.state.accounts["claude-code"]?.email !== undefined) store.update((s) => delete s.accounts["claude-code"].email);

  // Files still used by a chat or a task; the rest are deleted.
  function cleanFiles(olderThan) {
    const used = new Set();
    for (const c of store.state.conversations) for (const m of c.messages) for (const id of m.files || []) used.add(id);
    for (const t of store.state.tasks) for (const id of t.files || []) used.add(id);
    files.clean(used, olderThan);
  }
  cleanFiles();
  const withFiles = (m) => (m.files?.length ? { ...m, files: m.files.map((id) => files.brief(id) || { id, name: "file no longer stored", status: "unreadable", notes: [] }) } : m);

  // The files sent with a message or task. All must have been read already.
  function sentFiles(list) {
    const ids = [...new Set(Array.isArray(list) ? list : [])].slice(0, 50);
    for (const id of ids) {
      const f = files.get(id);
      if (!f) throw Object.assign(new Error("One of the files is gone. Attach it again."), { status: 400 });
      if (f.status === "reading") throw Object.assign(new Error(`${f.name} is still being read. Try again in a moment.`), { status: 409 });
    }
    return ids;
  }

  function json(res, status, body, headers = {}) {
    res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store", ...headers });
    res.end(JSON.stringify(body));
  }

  async function readJson(req) {
    const chunks = [];
    let size = 0;
    for await (const c of req) {
      size += c.length;
      if (size > 20_000_000) throw Object.assign(new Error("Request too large"), { status: 413 });
      chunks.push(c);
    }
    if (!chunks.length) return {};
    try {
      return JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } catch {
      throw Object.assign(new Error("Body is not valid JSON"), { status: 400 });
    }
  }

  function publicState() {
    const s = store.state;
    const accounts = {};
    for (const p of Object.keys(PROVIDER_NAMES)) {
      const a = s.accounts[p];
      accounts[p] = { connected: !!a, name: PROVIDER_NAMES[p], ...(p === "openai" && a ? { email: a.email } : {}) };
    }
    return {
      accounts,
      primary: s.primary,
      backups: s.backups,
      maxModels: MAX_MODELS,
      onboarded: !!s.onboardedAt,
      settings: s.settings,
      status: engine.status(),
      activity: s.activity.slice(0, 30),
      conversations: store.listConversations(),
      tasks: tasks.list(),
      proxy: { baseUrl: `http://127.0.0.1:${actualPort}/v1`, key: s.proxyKey, model: "stayember" },
    };
  }

  // Shown in the small approval window after OpenRouter sends the user back.
  // It tells the Stayember tab and closes itself.
  function finishPage(res, ok, message) {
    const esc = (t) => String(t).replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`);
    const msg = JSON.stringify({ stayember: "openrouter", ok, message }).replace(/</g, "\\u003c");
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
    res.end(`<!doctype html><meta charset="utf-8"><title>Stayember</title>
<body style="font:16px system-ui;background:#060a14;color:#e6ecff;display:grid;place-items:center;height:100vh;margin:0;text-align:center">
<div><div style="font-size:40px">${ok ? "✓" : "✗"}</div><p>${esc(message)}</p><p style="opacity:.6">${ok ? "This window closes by itself" : "Close this window and try again in Stayember"}</p></div>
<script>try{window.opener&&window.opener.postMessage(${msg},location.origin)}catch(e){}${ok ? "setTimeout(function(){window.close()},1200)" : ""}</script></body>`);
  }

  async function validateKey(provider, key) {
    const acct = { key };
    try {
      if (provider === "gemini") await providers.gemini.listModels(acct);
      else if (provider === "anthropic") await providers.anthropic.listModels(acct);
      else if (provider === "openrouter") await providers.openrouter.checkKey(acct);
      else throw Object.assign(new Error("Unknown provider"), { status: 400 });
    } catch (e) {
      if (e.kind === "auth" && e.status !== 403) e.message = "That key didn't work. Copy the whole key and paste it again.";
      throw e;
    }
    return acct;
  }

  async function models(provider) {
    if (provider === "openrouter") return providers.openrouter.listFreeModels();
    if (provider === "local" && store.state.accounts.local) return [{ id: store.state.accounts.local.model, name: store.state.accounts.local.name }];
    const acct = await engine.account(provider);
    return providers[provider].listModels(acct);
  }

  // The free models each connected free account may run. Anything else on them is refused.
  function freeModels(provider) {
    const acct = store.state.accounts[provider];
    if (provider === "zai" || provider === "groq") return acct.models || FREE[provider].models;
    if (provider === "local" || provider === "online") return [{ id: acct.model, name: acct.name }];
    return null; // not limited to a fixed list
  }

  // Checks a chosen model against the connected accounts. Returns { provider, model, name } or null.
  function usable(pick) {
    if (!pick || !Object.hasOwn(store.state.accounts, pick.provider)) return null;
    const { provider } = pick;
    const model = typeof pick.model === "string" ? pick.model : null;
    if (provider === "openrouter") return model?.endsWith(":free") ? { provider, model, name: pick.name || model } : null;
    const list = freeModels(provider);
    if (list) {
      const m = model === null ? list[0] : list.find((x) => x.id === model);
      return m ? { provider, model: m.id, name: m.name } : null;
    }
    return { provider, model, name: pick.name || null };
  }

  // Chat in the app: streams NDJSON events to the page. `resume` is a cut-short reply
  // (a saved message) to carry on with instead of writing a new one.
  const writing = new Set(); // chats with a reply being written
  async function streamChat(res, conversationId, first, resume = null) {
    namer.pause();
    res.writeHead(200, { "Content-Type": "application/x-ndjson", "Cache-Control": "no-store" });
    const controller = new AbortController();
    const emit = (ev) => res.write(`${JSON.stringify(ev)}\n`);
    emit(first);
    writing.add(conversationId);
    const convo = store.getConversation(conversationId);
    let settled = false; // the reply was saved, or there is nothing to save
    let soFar = () => null; // the reply as it stands, to save if it is cut short
    const save = (message) => {
      settled = true;
      if (!store.getConversation(conversationId)) return null; // the chat was deleted meanwhile
      if (resume) convo.messages = convo.messages.filter((m) => m.id !== resume.id);
      if (!message.failed) namer.add(conversationId, { provider: message.provider, model: message.model });
      return store.addMessage(conversationId, { role: "assistant", ...message });
    };
    const saveCutShort = (extra) => {
      const part = soFar();
      return part?.content.trim() ? save({ ...part, stopped: true, ...extra }) : null;
    };
    // Stop, or closing the page: keep what was written. Saved right here, not when the model
    // reacts, so a message sent straight after Stop comes after it.
    res.on("close", () => {
      controller.abort();
      if (!settled) saveCutShort(resume ? { failed: true } : {});
      settled = true;
      writing.delete(conversationId);
      namer.resume();
    });
    const history = () => trimHistory(convo.messages.filter((m) => m.id !== resume?.id).map(({ role, content, files }) => ({ role, content, ...(files?.length ? { files } : {}) })));
    // If a model runs out mid-reply, the text so far stays on screen and the next
    // model is asked to finish that same reply.
    let carry = resume?.content || "";
    let carryLabel = resume?.label || "";
    let writers = resume ? [...(resume.continuedFrom?.split(" → ") || []), resume.label] : []; // everyone who wrote a part, in order
    const before = (label) => (writers.at(-1) === label ? writers.slice(0, -1) : writers).join(" → ");
    let carryExtra = resume ? { provider: resume.provider, model: resume.model, tier: resume.tier } : {};
    // A model that ran out rests, so each retry reaches the next one and the engine says when
    // none is left. Failures that don't rest a model end it after 3. The 20 is for connections
    // that keep dropping, where models come back from their rest before the reply is done.
    for (let turn = 0, stuck = 0; turn < 20 && stuck < 3; turn++) {
      let fresh = ""; // text from this attempt
      let shown = carry; // what the page shows so far
      let flushed = !carry;
      let label = "";
      let target = null;
      let exact = null;
      const flush = () => {
        const joined = joinContinuation(carry, fresh);
        if (!joined.startsWith(shown)) {
          // The next model wrote another word where the last one was cut off.
          let same = 0;
          while (joined[same] === shown[same]) same++;
          emit({ type: "replace", text: joined, tail: joined.slice(joined.lastIndexOf(" ", same) + 1) });
        } else if (joined.length > shown.length) emit({ type: "delta", text: joined.slice(shown.length) });
        shown = joined;
        flushed = true;
      };
      soFar = () => {
        const content = fresh ? (flushed ? shown : joinContinuation(carry, fresh)) : carry;
        const by = label ? { label, ...target } : { label: carryLabel, ...carryExtra };
        return { content, ...by, ...(before(by.label) ? { continuedFrom: before(by.label) } : {}), ...(exact ? { exact } : {}) };
      };
      const messages = carry ? continuationMessages(history(), carry) : history();
      try {
        for await (const ev of engine.run({ messages }, { signal: controller.signal })) {
          if (ev.type === "using") {
            label = ev.label;
            target = { provider: ev.target.provider, model: ev.target.model, tier: ev.target.role };
            emit({ type: "using", label, role: ev.target.role, ...target, continuing: !!carry, from: before(label), because: ev.because });
          } else if (ev.type === "meta") {
            exact = mergeExact(exact, ev);
            emit({ type: "exact", exact });
          } else if (ev.type === "reading") {
            emit(ev);
          } else if (ev.type === "text") {
            fresh += ev.text;
            // Hold the first few hundred characters of a continuation to drop any repeat.
            if (flushed) {
              shown += ev.text;
              emit({ type: "delta", text: ev.text });
            } else if (fresh.length >= 300) flush();
          }
        }
        if (!flushed) flush();
        const content = carry ? shown : fresh;
        if (settled) return res.end(); // stopped just as it finished
        if (!content.trim()) {
          // An empty reply would show as a blank message and confuse the next model.
          emit({ type: "error", message: `${label || "The model"} gave an empty answer.` });
          return res.end();
        }
        const extra = before(label) ? { continuedFrom: before(label) } : {};
        const message = save({ content, label, ...target, ...extra, ...(exact ? { exact } : {}) });
        emit({ type: "done", message });
        return res.end();
      } catch (e) {
        if (controller.signal.aborted) return res.end();
        if (e.partial) {
          if (!["limit", "auth", "transient"].includes(e.kind)) stuck++;
          if (!flushed) flush();
          if (shown) {
            carry = shown;
            carryLabel = label;
            if (writers.at(-1) !== label) writers.push(label);
            carryExtra = target;
            emit({ type: "handoff", from: label, limit: e.kind === "limit" });
          } else emit({ type: "reset" });
          continue;
        }
        // Text that was already written stays, marked so it can be finished later.
        emit({ type: "error", kind: e.kind, message: e.message, nextTryAt: e.nextTryAt, kept: saveCutShort({ failed: true }) });
        return res.end();
      }
    }
    emit({ type: "error", message: "The reply kept getting cut off. Check your internet connection and try again.", kept: saveCutShort({ failed: true }) });
    res.end();
  }

  // ---------------------------------------------------------------- work in a folder (the terminal)
  const textOnly = (env) => Object.fromEntries(Object.entries(env && typeof env === "object" ? env : {}).filter(([, v]) => typeof v === "string"));

  async function handleWork(req, res, p, body) {
    // Claude Code asking whether it may use a tool. The secret belongs to one running request.
    if (p === "/api/work/hook") return json(res, 200, await work.fromHook(body));
    if (!work.allowed(req.headers["x-stayember-work"])) return json(res, 403, { error: "Only the stayember command can do this." });
    if (p === "/api/work/open") return json(res, 200, work.open(String(body.cwd || ""), body.trust === true));
    if (p === "/api/work/answer") return json(res, 200, { ok: work.answer(body.id, body) });
    if (p === "/api/work/undo") return json(res, 200, work.undoLast(body.id));
    if (p === "/api/work/session") {
      const s = work.load(body.id);
      if (!s) return json(res, 404, { error: "That work is no longer saved." });
      const talk = s.messages.filter((m) => !m.note && !m.check && m.role !== "tool" && m.content?.trim()).slice(-4);
      return json(res, 200, { id: s.id, title: s.title, talk: talk.map(({ role, content }) => ({ role, content })) });
    }
    if (p === "/api/work/claude") {
      // Claude Code sessions to pick up. Their full text stays here; the terminal shows a summary.
      const { root } = work.open(String(body.cwd || ""));
      const found = await work.claudeSessions(root, { env: textOnly(body.env), cwd: String(body.cwd), max: body.all ? 8 : 1 });
      const sessions = found.sessions.map(({ id, at, asked, said, stopped, changed, left, open, already, messages }) => ({ id, at, asked: asked.slice(0, 2000), said: said.slice(-2000), stopped, changed: changed.map((f) => locate(root, f).shown), left, open, already, steps: messages.filter((m) => m.role === "tool").length }));
      return json(res, 200, { ...found, sessions });
    }
    if (p === "/api/work/pickup") {
      const { root } = work.open(String(body.cwd || ""));
      const { session } = await work.pickUp(root, String(body.claudeId || ""), { env: textOnly(body.env), cwd: String(body.cwd) });
      return json(res, 200, { id: session.id, title: session.title });
    }
    if (p === "/api/work/unchecked") {
      const s = work.load(body.id);
      return json(res, 200, { work: s && !work.turns.has(s.id) ? await work.unchecked(s) : null });
    }
    if (p === "/api/work/settle") return json(res, 200, work.settle(body.id, body.putBack === true));
    if (p !== "/api/work/run") return json(res, 404, { error: "Not found" });

    const text = String(body.text || "").trim();
    const { carryOn, check } = body; // go on with picked up work, or check what a backup did
    if (!text && !((carryOn || check) && body.id)) return json(res, 400, { error: "Say what to do." });
    const { root } = work.open(String(body.cwd || ""));
    const session = body.id ? work.load(body.id) : work.create(root);
    if (!session || session.root !== root) return json(res, 404, { error: "That work belongs to another folder or is no longer saved." });
    if (work.turns.has(session.id)) return json(res, 409, { error: "Stayember is already working on this in another window." });
    const mine = choices.get(body.window) || { auto: { edits: false }, allowed: new Set() };
    if (typeof body.window === "string") {
      choices.delete(body.window);
      choices.set(body.window, mine);
      if (choices.size > 50) choices.delete(choices.keys().next().value);
    }
    mine.auto.edits = body.autoEdits === true;
    const env = textOnly(body.env);

    res.writeHead(200, { "Content-Type": "application/x-ndjson", "Cache-Control": "no-store" });
    const controller = new AbortController();
    res.on("close", () => controller.abort());
    const emit = (ev) => res.write(`${JSON.stringify(ev)}\n`);
    // Waiting for an answer or a limit can take hours; empty lines keep the connection open.
    const beat = setInterval(() => res.write("\n"), 20_000);
    emit({ type: "start", id: session.id });
    try {
      const opts = { emit, signal: controller.signal, env, hookUrl: `http://127.0.0.1:${actualPort}/api/work/hook`, ...mine };
      if (check) await work.check(session, opts);
      else await work.run(session, text, { ...opts, carryOn: !text });
    } catch (e) {
      if (!controller.signal.aborted) emit({ type: "error", message: e.message, kind: e.kind });
    } finally {
      clearInterval(beat);
      res.end();
    }
  }

  // ---------------------------------------------------------------- /v1 for other apps
  function chunk(id, model, delta, finish = null) {
    return `data: ${JSON.stringify({ id, object: "chat.completion.chunk", created: Math.floor(Date.now() / 1000), model, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
  }

  function errorStatus(e) {
    return e.kind === "out" ? 429 : e.kind === "auth" ? 401 : e.kind === "rejected" ? 400 : 502;
  }

  async function chatCompletions(req, res, body) {
    if (!Array.isArray(body.messages) || !body.messages.length) {
      return json(res, 400, { error: { message: "messages is required", type: "invalid_request_error" } });
    }
    const request = { messages: body.messages, tools: body.tools, toolChoice: body.tool_choice, external: true };
    const id = `chatcmpl-stayember-${Date.now().toString(36)}`;
    const controller = new AbortController();
    res.on("close", () => controller.abort());
    const fail = (e) => {
      const headers = e.nextTryAt ? { "Retry-After": String(Math.max(1, Math.ceil((e.nextTryAt - Date.now()) / 1000))) } : {};
      json(res, errorStatus(e), { error: { message: e.message, type: e.kind || "error" } }, headers);
    };

    if (!body.stream) {
      try {
        const r = await engine.complete(request, { signal: controller.signal });
        const message = { role: "assistant", content: r.content || (r.tool_calls.length ? null : "") };
        if (r.tool_calls.length) message.tool_calls = r.tool_calls;
        return json(
          res,
          200,
          { id, object: "chat.completion", created: Math.floor(Date.now() / 1000), model: r.label, choices: [{ index: 0, message, finish_reason: r.finish_reason }] },
          { "X-Stayember-Model": encodeURIComponent(r.label) },
        );
      } catch (e) {
        return fail(e);
      }
    }

    let started = false;
    let model = "stayember";
    try {
      for await (const ev of engine.run(request, { signal: controller.signal })) {
        if (ev.type === "using") {
          model = ev.label;
          started = true;
          res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-store", "X-Stayember-Model": encodeURIComponent(model) });
          res.write(chunk(id, model, { role: "assistant", content: "" }));
        } else if (ev.type === "text") {
          res.write(chunk(id, model, { content: ev.text }));
        } else if (ev.type === "tool") {
          const tc = { index: ev.index };
          if (ev.id) (tc.id = ev.id), (tc.type = "function");
          tc.function = {};
          if (ev.name) tc.function.name = ev.name;
          if (ev.arguments) tc.function.arguments = ev.arguments;
          res.write(chunk(id, model, { tool_calls: [tc] }));
        } else if (ev.type === "finish") {
          res.write(chunk(id, model, {}, ev.reason));
        }
      }
      res.write("data: [DONE]\n\n");
      res.end();
    } catch (e) {
      if (controller.signal.aborted) return res.end();
      if (!started) return fail(e);
      // Already streaming: report the error in the stream; the app's retry goes to the next model.
      res.write(`data: ${JSON.stringify({ error: { message: e.message, type: e.kind } })}\n\n`);
      res.end();
    }
  }

  // Local-only safety: reject other hosts (DNS rebinding) and cross-site requests.
  function allowed(req) {
    const host = req.headers.host || "";
    if (host !== `127.0.0.1:${actualPort}` && host !== `localhost:${actualPort}`) return false;
    const o = req.headers.origin;
    if (o && o !== `http://127.0.0.1:${actualPort}` && o !== `http://localhost:${actualPort}`) return false;
    // File uploads are raw bytes. Browsers ask permission before sending that type from
    // another site, and Stayember never gives it, so this stays safe.
    if (req.method === "POST" && /^\/api\/files(\?|$)/.test(req.url) && req.headers["content-type"] === "application/octet-stream") return true;
    if (req.method !== "GET" && req.method !== "HEAD" && !(req.headers["content-type"] || "").includes("application/json")) {
      return false;
    }
    return true;
  }

  async function handle(req, res) {
    const url = new URL(req.url, `http://127.0.0.1:${actualPort}`);
    const p = url.pathname;

    if (!allowed(req)) return json(res, 403, { error: "Forbidden" });

    // Endpoint for other apps (OpenAI-compatible). Needs the local Stayember key.
    if (p.startsWith("/v1/")) {
      if ((req.headers.authorization || "") !== `Bearer ${store.state.proxyKey}`) {
        return json(res, 401, { error: { message: "Use the Stayember key shown in the app as the API key.", type: "auth" } });
      }
      if (req.method === "GET" && p === "/v1/models") {
        return json(res, 200, { object: "list", data: [{ id: "stayember", object: "model", owned_by: "stayember" }] });
      }
      if (req.method === "POST" && p === "/v1/chat/completions") return chatCompletions(req, res, await readJson(req));
      return json(res, 404, { error: { message: "Not found" } });
    }

    // ChatGPT sign-in callback (the browser lands here after OpenAI's sign-in page).
    if (req.method === "GET" && p === "/auth/openrouter") {
      const q = Object.fromEntries(url.searchParams);
      const pending = pendingSignIns.get(`or:${q.state}`);
      pendingSignIns.delete(`or:${q.state}`);
      if (!pending && justConnected(store.state.accounts.openrouter?.connectedAt)) return finishPage(res, true, "Free models are connected");
      try {
        const acct = await providers.openrouter.completeAuthorization(q, pending);
        await providers.openrouter.checkKey(acct); // make sure the new key works before saying so
        store.update((s) => {
          s.accounts.openrouter = acct;
          for (const k of Object.keys(s.cooldowns)) if (k.startsWith("openrouter")) delete s.cooldowns[k];
        });
        if (pending?.popup) return finishPage(res, true, "Free models are connected, Stayember uses them when your main plan runs out");
        res.writeHead(302, { Location: "/?connected=openrouter" });
      } catch (e) {
        if (!pending || pending.popup) return finishPage(res, false, plainMessage(e));
        res.writeHead(302, { Location: `/?signin_error=${encodeURIComponent(plainMessage(e))}` });
      }
      return res.end();
    }
    if (req.method === "GET" && p === "/auth/callback") {
      const q = Object.fromEntries(url.searchParams);
      const pending = pendingSignIns.get(q.state);
      pendingSignIns.delete(q.state);
      // The page was reloaded, or opened again from the browser's history.
      if (!pending && justConnected(store.state.accounts.openai?.saved_at)) {
        res.writeHead(302, { Location: "/?connected=openai" });
        return res.end();
      }
      // A first sign-in registers this app and returns its own client id. Keep it even if
      // the next step fails, so another try doesn't register again.
      const issued = pending && !pending.clientId && !q.error && q.client_id;
      if (issued) store.update((s) => (s.openaiClientId = issued));
      try {
        const record = await providers.openai.completeAuthorization(q, pending, { hostId: store.state.hostId });
        store.update((s) => {
          s.accounts.openai = record;
          delete s.cooldowns.openai;
          if (!s.primary) s.primary = { provider: "openai", model: null };
        });
        res.writeHead(302, { Location: "/?connected=openai" });
      } catch (e) {
        // OpenAI can refuse the code right after registering. Its guide says to start a fresh
        // sign-in with the issued id, so do that once before showing an error.
        if (e.code === "invalid_grant" && !pending.retried) {
          res.writeHead(302, { Location: startChatGPTSignIn({ retried: true }) });
          return res.end();
        }
        // Still refused: the saved id may belong to another account, so next time register again.
        if (["invalid_grant", "invalid_client"].includes(e.code)) store.update((s) => delete s.openaiClientId);
        res.writeHead(302, { Location: `/?signin_error=${encodeURIComponent(plainMessage(e))}` });
      }
      return res.end();
    }

    if (p.startsWith("/api/")) {
      if (req.method === "POST" && p === "/api/files") return json(res, 200, await files.add(url.searchParams.get("name"), req));
      const body = req.method === "POST" ? await readJson(req) : {};

      if (req.method === "POST" && p.startsWith("/api/work/")) return handleWork(req, res, p, body);

      // Attached files: how reading is going, what was read, and removing one.
      const fileMatch = p.match(/^\/api\/files\/([\w-]+)(\/text)?$/);
      if (fileMatch && req.method === "GET") {
        const f = files.brief(fileMatch[1]);
        if (!f) return json(res, 404, { error: "File not found" });
        return json(res, 200, fileMatch[2] ? { ...f, text: files.text(f.id).slice(0, 200_000) } : f);
      }
      if (fileMatch && req.method === "POST" && body.action === "delete") {
        files.remove(fileMatch[1]);
        return json(res, 200, { ok: true });
      }

      if (req.method === "GET" && p === "/api/state") return json(res, 200, publicState());
      if (req.method === "POST" && p === "/api/shutdown" && onShutdown) {
        json(res, 200, { ok: true });
        setTimeout(onShutdown, 100);
        return;
      }
      if (req.method === "GET" && p === "/api/models") return json(res, 200, { models: await models(url.searchParams.get("provider")) });
      if (req.method === "GET" && p === "/api/free-models") return json(res, 200, { models: await providers.openrouter.listFreeModels() });

      if (req.method === "POST" && p === "/api/connect/openai") {
        return json(res, 200, { url: startChatGPTSignIn() });
      }

      if (req.method === "POST" && p === "/api/connect/openrouter") {
        const { url: authUrl, pending } = providers.openrouter.createAuthorization(`http://127.0.0.1:${actualPort}/auth/openrouter`);
        if (body.popup) pending.popup = true;
        for (const [k, v] of pendingSignIns) if (Date.now() - v.createdAt > 15 * 60_000) pendingSignIns.delete(k);
        pendingSignIns.set(`or:${pending.state}`, pending);
        return json(res, 200, { url: authUrl });
      }

      // Claude setup, step by step: check, install Claude Code, sign in, connect.
      if (req.method === "POST" && p === "/api/connect/claude-code/install") {
        await providers["claude-code"].install();
        return json(res, 200, { ok: true });
      }
      if (req.method === "POST" && p === "/api/connect/claude-code/login") {
        const { url } = await providers["claude-code"].startLogin(store.state.accounts["claude-code"]);
        return json(res, 200, { url });
      }
      if (req.method === "POST" && p === "/api/connect/claude-code") {
        let info;
        try {
          info = await providers["claude-code"].checkInstalled(store.state.accounts["claude-code"]);
        } catch (e) {
          if (e.step) return json(res, 409, { error: e.message, step: e.step });
          throw e;
        }
        providers["claude-code"].stopLogin?.();
        store.update((s) => {
          s.accounts["claude-code"] = { connectedAt: Date.now(), version: info.version };
          delete s.cooldowns["claude-code"];
          if (!s.primary) s.primary = { provider: "claude-code", model: "", name: "Default model" };
        });
        return json(res, 200, publicState());
      }

      if (req.method === "POST" && p === "/api/connect/key") {
        const key = String(body.key || "").trim();
        if (!key) return json(res, 400, { error: "Paste a key first." });
        const acct = await validateKey(body.provider, key);
        store.update((s) => {
          s.accounts[body.provider] = acct;
          delete s.cooldowns[body.provider];
          if (s.usage) delete s.usage[body.provider]; // it may be another account
          if (!s.primary && body.provider !== "openrouter") s.primary = { provider: body.provider, model: null };
        });
        return json(res, 200, publicState());
      }

      // The free model on this computer, set up on request.
      if (req.method === "GET" && p === "/api/free/status") {
        return json(res, 200, { local: localSetup });
      }
      // The free online model: no account, turned on with one Confirm.
      if (req.method === "POST" && p === "/api/free/online/connect") {
        const info = await providers.online.check();
        store.update((s) => {
          s.accounts.online = { ...info, connectedAt: Date.now() };
          for (const k of Object.keys(s.cooldowns)) if (k.startsWith("online")) delete s.cooldowns[k];
        });
        return json(res, 200, publicState());
      }
      // A free model on the user's own free account: checked with a real question first.
      if (req.method === "POST" && p === "/api/free/connect") {
        if (!Object.hasOwn(FREE, body.provider)) return json(res, 400, { error: "Unknown provider" });
        const key = String(body.key || "").trim();
        if (!key || /[^\x21-\x7e]/.test(key)) return json(res, 400, { error: "That doesn't look like a key. Copy the whole key and paste it again." });
        const working = await checkFreeKey(body.provider, key);
        store.update((s) => {
          s.accounts[body.provider] = { key, free: true, models: working, connectedAt: Date.now() };
          for (const k of Object.keys(s.cooldowns)) if (k.split(":")[0] === body.provider) delete s.cooldowns[k];
          if (!s.primary && body.provider === "gemini") s.primary = { provider: "gemini", model: working[0].id, name: working[0].name };
        });
        return json(res, 200, publicState());
      }
      if (req.method === "POST" && p === "/api/free/local/setup") {
        if (!["checking", "installing", "starting", "downloading"].includes(localSetup.phase)) {
          localSetup = { phase: "checking", message: "Checking this computer…" };
          providers.local
            .setup((st) => (localSetup = { ...localSetup, ...st }))
            .then(({ model, name }) => {
              store.update((s) => {
                s.accounts.local = { model, name, connectedAt: Date.now() };
                delete s.cooldowns[`local:${model}`];
              });
              localSetup = { phase: "done", message: `${name} is ready on this computer.`, model };
            })
            .catch((e) => (localSetup = { phase: "error", message: e.message }));
        }
        return json(res, 202, { local: localSetup });
      }

      if (req.method === "POST" && p === "/api/disconnect") {
        store.update((s) => {
          if (body.provider === "openai" && s.accounts.openai) s.openaiClientId = s.accounts.openai.client_id;
          delete s.accounts[body.provider];
          for (const k of Object.keys(s.usage || {})) if (k.split(":")[0] === body.provider) delete s.usage[k];
          if (s.primary?.provider === body.provider) s.primary = null;
          s.backups = s.backups.filter((b) => b.provider !== body.provider);
        });
        return json(res, 200, publicState());
      }

      if (req.method === "POST" && p === "/api/primary") {
        if (!Object.hasOwn(store.state.accounts, body.provider)) return json(res, 400, { error: "Connect that account first." });
        const pick = usable(body);
        if (!pick) return json(res, 400, { error: "That model isn't available on this account." });
        store.update((s) => {
          s.primary = pick;
          delete s.cooldowns[body.provider]; // try the newly chosen account on the next request
        });
        return json(res, 200, publicState());
      }

      // The setup guide: every model on offer, saving the picks (main, then backups),
      // and one tiny real question to a picked model.
      if (req.method === "GET" && p === "/api/catalog") {
        return json(res, 200, await buildCatalog({ state: store.state, providers, account: (x) => engine.account(x) }));
      }
      if (req.method === "POST" && p === "/api/setup") {
        const picks = [];
        for (const raw of (Array.isArray(body.picks) ? body.picks : []).slice(0, MAX_MODELS)) {
          const pick = usable(raw);
          if (!pick) return json(res, 400, { error: `${String(raw?.name || "A model").slice(0, 80)} isn't connected yet.` });
          if (!picks.some((x) => x.provider === pick.provider && x.model === pick.model)) picks.push(pick);
        }
        if (!picks.length) return json(res, 400, { error: "Pick at least one model." });
        const [main, ...backups] = picks;
        store.update((s) => {
          if (s.primary?.provider !== main.provider || s.primary?.model !== main.model) delete s.cooldowns[main.provider];
          s.primary = main;
          s.backups = backups.map((b) => ({ ...b, name: b.name || b.model }));
          s.settings.backupCount = Math.max(s.settings.backupCount, backups.length);
          s.onboardedAt = Date.now();
        });
        return json(res, 200, publicState());
      }
      if (req.method === "POST" && p === "/api/setup/test") {
        const pick = usable(body);
        if (!pick) return json(res, 400, { error: "Connect that account first." });
        const started = Date.now();
        let text = "";
        const signal = AbortSignal.timeout(120_000);
        try {
          const acct = await engine.account(pick.provider);
          const messages = [{ role: "user", content: "Reply with one short, friendly sentence that says you are ready to work." }];
          for await (const ev of providers[pick.provider].stream(acct, { messages, model: pick.model }, { signal })) if (ev.type === "text") text += ev.text;
        } catch (e) {
          if (signal.aborted) throw new ProviderError("transient", "No answer after two minutes. Try again.", { provider: pick.provider });
          throw e;
        }
        if (!text.trim()) throw new ProviderError("transient", "The model gave an empty answer. Try again.", { provider: pick.provider });
        return json(res, 200, { text: text.trim().slice(0, 300), ms: Date.now() - started });
      }

      if (req.method === "POST" && p === "/api/backups") {
        const list = (Array.isArray(body.backups) ? body.backups : [])
          .map(usable)
          .filter((b, i, all) => b && all.findIndex((x) => x?.provider === b.provider && x.model === b.model) === i)
          .slice(0, MAX_MODELS - 1)
          .map((b) => ({ provider: b.provider, model: b.model, name: b.name || b.model }));
        store.update((s) => {
          s.backups = list;
          s.settings.backupCount = Math.max(s.settings.backupCount, list.length);
        });
        return json(res, 200, publicState());
      }

      if (req.method === "POST" && p === "/api/settings") {
        if (body.claudeEffort !== undefined && body.claudeEffort !== "" && !EFFORTS.includes(body.claudeEffort)) {
          return json(res, 400, { error: `Effort must be one of: ${EFFORTS.join(", ")}, or empty for Claude Code's own setting.` });
        }
        // The same setting for any other account: { effort: { provider, level } }
        const pick = body.effort;
        if (pick !== undefined && (!Object.hasOwn(PROVIDER_NAMES, pick?.provider || "") || (pick.level !== "" && !(pick.provider === "claude-code" ? EFFORTS.includes(pick.level) : isLevel(pick.level))))) {
          return json(res, 400, { error: "That effort level doesn't exist." });
        }
        store.update((s) => {
          if (pick?.provider === "claude-code") s.settings.claudeEffort = pick.level;
          else if (pick) s.settings.efforts = { ...s.settings.efforts, [pick.provider]: pick.level };
          if (body.claudeEffort !== undefined) s.settings.claudeEffort = body.claudeEffort;
          for (const k of ["backupCount", "retryMainMinutes", "backupCooldownMinutes"]) {
            const v = Number(body[k]);
            if (Number.isInteger(v) && v >= 1 && v <= 1440) s.settings[k] = v;
          }
        });
        return json(res, 200, publicState());
      }

      if (req.method === "POST" && p === "/api/retry-main") {
        store.update((s) => {
          if (s.primary) delete s.cooldowns[s.primary.provider];
        });
        return json(res, 200, publicState());
      }

      // Tasks
      if (req.method === "POST" && p === "/api/tasks") {
        const goal = String(body.goal || "").trim();
        if (!goal) return json(res, 400, { error: "Describe the task first." });
        return json(res, 200, { task: tasks.create(goal, sentFiles(body.files)), state: publicState() });
      }
      const taskMatch = p.match(/^\/api\/tasks\/([\w-]+)$/);
      if (taskMatch && req.method === "GET") {
        const t = tasks.get(taskMatch[1]);
        return t ? json(res, 200, withFiles(t)) : json(res, 404, { error: "Not found" });
      }
      if (taskMatch && req.method === "POST") {
        const id = taskMatch[1];
        if (body.action === "pause") tasks.pause(id);
        else if (body.action === "resume") tasks.resume(id);
        else if (body.action === "delete") {
          tasks.remove(id);
          cleanFiles();
        }
        else return json(res, 400, { error: "Unknown action" });
        return json(res, 200, publicState());
      }

      // The failover chain as the screen shows it: main model, then backups.
      if (req.method === "GET" && p === "/api/chain") {
        const now = Date.now();
        const st = store.state;
        const targets = await engine.chain(url.searchParams.get("work") ? { work: true, tools: TOOLS } : {});
        // The page asks again every few seconds, so it doesn't wait for OpenRouter's count.
        const counted = engine.refreshUsage(targets);
        if (url.searchParams.get("count")) await Promise.race([counted, new Promise((r) => setTimeout(r, 2500))]);
        const chain = targets.map((t) => ({
          role: t.role,
          provider: t.provider,
          model: t.model,
          label: targetLabel(t),
          coolingUntil: engine.coolingUntil(t) > now ? engine.coolingUntil(t) : null,
          coolingReason: st.coolReasons?.[engine.cooldownKey(t)] || null,
          usage: engine.usage(t),
          active: !!st.lastUsed && st.lastUsed.provider === t.provider && (st.lastUsed.model || "") === (t.model || ""),
        }));
        for (const t of chain) if (t.active && st.lastUsed.exact) t.exact = st.lastUsed.exact;
        // What each model can be set to, and what its next message runs on.
        await Promise.all(
          chain.map(async (t) => {
            t.levels = await engine.effortLevels(t);
            t.effort = t.provider === "claude-code" ? st.settings.claudeEffort || "" : await engine.effortFor(t);
          }),
        );
        return json(res, 200, { chain, autoBackups: !(st.backups || []).length });
      }

      // Conversations
      const convoMatch = p.match(/^\/api\/conversations\/([\w-]+)$/);
      if (convoMatch && req.method === "GET") {
        const c = store.getConversation(convoMatch[1]);
        return c ? json(res, 200, { ...c, messages: c.messages.map(withFiles), writing: writing.has(c.id) }) : json(res, 404, { error: "Not found" });
      }
      if (convoMatch && req.method === "POST" && body.action === "delete") {
        const ids = (store.getConversation(convoMatch[1])?.messages || []).flatMap((m) => m.files || []);
        store.deleteConversation(convoMatch[1]);
        for (const id of ids) if (!store.state.tasks.some((t) => t.files?.includes(id))) files.remove(id);
        return json(res, 200, publicState());
      }
      if (convoMatch && req.method === "POST" && body.action === "rename") {
        store.renameConversation(convoMatch[1], body.title);
        return json(res, 200, publicState());
      }
      if (req.method === "POST" && p === "/api/import") {
        const result = store.importConversations(body.conversations);
        return json(res, 200, { ...result, state: publicState() });
      }
      // Try again: answers the last message, or finishes a reply that was cut short.
      if (req.method === "POST" && p === "/api/chat" && body.retry) {
        const convo = store.getConversation(body.conversationId);
        const last = convo?.messages.at(-1);
        if (!last) return json(res, 404, { error: "That chat is no longer here." });
        if (writing.has(convo.id)) return json(res, 409, { error: "This reply is still being written." });
        const resume = last.role === "assistant" ? last : null;
        if (resume && !resume.stopped) return json(res, 409, { error: "This message already has a reply." });
        // If everything is resting, a person asking is a good reason to really try again.
        const chain = await engine.chain();
        if (chain.length && chain.every((t) => engine.coolingUntil(t) > Date.now())) {
          store.update((s) => {
            for (const t of chain) delete s.cooldowns[engine.cooldownKey(t)];
          });
        }
        return streamChat(res, convo.id, { type: "start", conversationId: convo.id, ...(resume ? { carry: resume.content, carryLabel: resume.label } : {}) }, resume);
      }
      if (req.method === "POST" && p === "/api/chat") {
        const text = String(body.text || "").trim();
        const sent = sentFiles(body.files);
        if (!text && !sent.length) return json(res, 400, { error: "Type a message first." });
        let id = body.conversationId;
        if (!id || !store.getConversation(id)) id = store.createConversation().id;
        const userMessage = store.addMessage(id, { role: "user", content: text, ...(sent.length ? { files: sent } : {}) });
        if (!text && store.getConversation(id).messages.length === 1) store.renameConversation(id, files.get(sent[0]).name, { keepAuto: true });
        return streamChat(res, id, { type: "start", conversationId: id, userMessage: withFiles(userMessage) });
      }

      return json(res, 404, { error: "Not found" });
    }

    // Static files
    const file = path.join(PUBLIC, p === "/" ? "index.html" : p);
    if (!file.startsWith(PUBLIC + path.sep)) return json(res, 404, { error: "Not found" });
    fs.readFile(file, (err, data) => {
      if (err) return json(res, 404, { error: "Not found" });
      res.writeHead(200, { "Content-Type": TYPES[path.extname(file)] || "application/octet-stream" });
      res.end(data);
    });
  }

  const server = http.createServer((req, res) => {
    handle(req, res).catch((e) => {
      if (res.headersSent) return res.end();
      const status = e.status || (e instanceof ProviderError ? errorStatus(e) : 400);
      json(res, status, { error: plainMessage(e), kind: e.kind });
    });
  });

  return {
    server,
    store,
    engine,
    tasks,
    work,
    listen(p = port) {
      return new Promise((resolve) => {
        server.listen(p, "127.0.0.1", () => {
          actualPort = server.address().port;
          resolve(actualPort);
        });
      });
    },
    close() {
      tasks.stop();
      namer.close();
      providers["claude-code"]?.stopLogin?.(); // a sign-in page nobody finished
      work.close();
      files.close();
      server.close();
    },
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.PORT) || 3220;
  const app = createApp({ port, onShutdown: () => (app.close(), process.exit(0)) });
  app.server.on("error", (e) => {
    if (e.code !== "EADDRINUSE") throw e;
    console.log(`Stayember is already running at http://127.0.0.1:${port} (maybe started by the stayember command).`);
    process.exit(0);
  });
  app.listen(port).then((p) => {
    console.log(`Stayember is running. Open http://127.0.0.1:${p} in your browser.`);
    console.log("Keep this window open: background tasks run while it is open.");
  });
}
