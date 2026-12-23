#!/usr/bin/env node
// Stayember in the terminal. Talks to the same local Stayember server as the app (127.0.0.1),
// so chats, accounts and background tasks are shared between the two.
// Starts the server in the background by itself when it isn't running.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { cmdWork } from "./work.js";
import { chainUsage, NEARLY } from "../public/usage.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, "..");
const VERSION = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8")).version;
const PORT = Number(process.env.STAYEMBER_PORT || process.env.PORT) || 3220;
const BASE = `http://127.0.0.1:${PORT}`;

// ------------------------------------------------------------------ looks
const useColor = process.stdout.isTTY && !process.env.NO_COLOR;
const paint = (code) => (s) => (useColor ? `\x1b[${code}m${s}\x1b[0m` : String(s));
const c = { dim: paint(2), bold: paint(1), cyan: paint(36), green: paint(32), yellow: paint(33), red: paint(31), magenta: paint(35) };
const out = (s = "") => process.stdout.write(`${s}\n`);
process.stdout.on("error", (e) => process.exit(e.code === "EPIPE" ? 0 : 1)); // for example: stayember status | head
const fail = (msg) => {
  process.stderr.write(`${c.red("✗")} ${msg}\n`);
  process.exitCode = 1;
};

const ALIASES = {
  chatgpt: "openai", gpt: "openai", openai: "openai",
  claude: "claude-code", "claude-code": "claude-code",
  "claude-api": "anthropic", anthropic: "anthropic",
  gemini: "gemini",
  glm: "zai", zai: "zai", "gpt-oss": "groq", groq: "groq",
  free: "online", online: "online", openrouter: "openrouter",
  local: "local", ollama: "local",
};
const providerOf = (name) => ALIASES[String(name || "").toLowerCase()];

function ago(ms) {
  const s = Math.round(Math.abs(ms) / 1000);
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.round(s / 60)} min`;
  return `${Math.floor(s / 3600)} h ${Math.round((s % 3600) / 60)} min`;
}
const clock = (t) => new Date(t).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
// Weekly limits reset on another day, so that day is named.
const soon = (t) => (new Date(t).toDateString() === new Date().toDateString() ? clock(t) : `${new Date(t).toLocaleDateString([], { weekday: "short", month: "short", day: "numeric" })} ${clock(t)}`);

// ------------------------------------------------------------------ server
async function api(method, p, body, { signal } = {}) {
  if (method !== "GET" && body === undefined) body = {};
  const res = await fetch(BASE + p, {
    method,
    signal,
    headers: body !== undefined ? { "Content-Type": "application/json" } : {},
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  if (res.headers.get("content-type")?.includes("ndjson")) return res;
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.error?.message || data.error || `Stayember answered ${res.status}`), { status: res.status, data });
  return data;
}

async function running() {
  try {
    await api("GET", "/api/state");
    return true;
  } catch {
    return false;
  }
}

async function ensureServer() {
  if (await running()) return;
  if (process.env.STAYEMBER_NO_SPAWN) throw new Error(`Stayember isn't running on ${BASE}.`);
  const child = spawn(process.execPath, [path.join(ROOT, "src", "server.js")], {
    cwd: ROOT,
    detached: true,
    stdio: "ignore",
    windowsHide: true,
    env: { ...process.env, PORT: String(PORT) },
  });
  child.unref();
  for (let i = 0; i < 50; i++) {
    await sleep(200);
    if (await running()) return;
  }
  throw new Error("Couldn't start Stayember. Try `stayember serve` to see what goes wrong.");
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function openBrowser(url) {
  const [cmd, args] =
    process.platform === "win32" ? ["rundll32", ["url.dll,FileProtocolHandler", url]]
    : process.platform === "darwin" ? ["open", [url]]
    : ["xdg-open", [url]];
  if (process.env.STAYEMBER_NO_BROWSER) return;
  try {
    spawn(cmd, args, { detached: true, stdio: "ignore", windowsHide: true }).on("error", () => {}).unref();
  } catch {}
}

// ------------------------------------------------------------------ prompts
function ask(question, { hidden = false } = {}) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: !!process.stdin.isTTY });
    if (hidden && process.stdin.isTTY) {
      rl._writeToOutput = (s) => {
        if (s.includes(question)) rl.output.write(s);
        else if (!/[\r\n]/.test(s)) rl.output.write("*".repeat(s.length));
        else rl.output.write(s);
      };
    }
    rl.question(question, (a) => {
      rl.close();
      resolve(a.trim());
    });
  });
}
const yes = async (q) => /^y(es)?$/i.test(await ask(`${q} ${c.dim("(y/n)")} `));

// ------------------------------------------------------------------ chat
// Sends one message and prints the reply as it streams. Shows when a model runs out
// and the next one takes over the same reply.
async function sendChat(text, conversationId, { signal, files } = {}) {
  const res = await api("POST", "/api/chat", { text, conversationId, files }, { signal });
  if (!res.body) throw new Error("No reply stream.");
  const decoder = new TextDecoder();
  let buf = "";
  let id = conversationId;
  let atLineStart = true;
  let result = { ok: false };
  let exact = null;
  const write = (s) => {
    if (!s) return;
    process.stdout.write(s);
    atLineStart = s.endsWith("\n");
  };
  const note = (s) => {
    if (!atLineStart) write("\n");
    write(`${s}\n`);
  };
  for await (const chunk of res.body) {
    buf += decoder.decode(chunk, { stream: true });
    let nl;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      const ev = JSON.parse(line);
      if (ev.type === "start") id = ev.conversationId;
      else if (ev.type === "using") {
        if (ev.continuing) note(c.yellow(`↪ ${ev.label} continues the same reply:`));
        else note(c.cyan(`● ${ev.label}`) + (ev.role && ev.role !== "main" ? c.dim("  (backup)") : ""));
      } else if (ev.type === "reading") note(c.dim(`  ${ev.label} is reading ${ev.file} (${ev.from}% to ${ev.to}%)`));
      else if (ev.type === "exact") exact = ev.exact;
      else if (ev.type === "delta") write(ev.text);
      else if (ev.type === "replace") write(`${atLineStart ? "" : " "}${ev.tail}`); // printed text can't be taken back
      else if (ev.type === "handoff") note(c.yellow(`⚡ ${ev.from} ${ev.limit ? "ran out of usage" : "stopped"} mid-reply. Handing over…`));
      else if (ev.type === "reset") note(c.yellow("⚡ That model stopped before writing anything. Trying the next one…"));
      else if (ev.type === "done") {
        if (!atLineStart) write("\n");
        if (exact) note(c.dim(`  ${[exact.model, exact.effort && `${["on", "off"].includes(exact.effort) ? `thinking ${exact.effort}` : `${exact.effort} effort`}`].filter(Boolean).join(" · ")}`));
        result = { ok: true, message: ev.message };
      } else if (ev.type === "error") {
        note(c.red(`✗ ${ev.message}`) + (ev.nextTryAt ? c.dim(`  (next try at ${clock(ev.nextTryAt)})`) : ""));
        result = { ok: false, error: ev.message };
      }
    }
  }
  return { ...result, conversationId: id };
}

// Hands a file to Stayember and waits until it has been read. Returns its id.
async function addFile(file) {
  const full = path.resolve(file.replace(/^(["'])(.*)\1$/, "$2").replace(/^~(?=[\\/])/, os.homedir()));
  let stat;
  try {
    stat = fs.statSync(full);
  } catch {
    throw new Error(`There is no file at ${full}`);
  }
  if (stat.isDirectory()) throw new Error(`${path.basename(full)} is a folder. Zip it first, then attach the .zip.`);
  const res = await fetch(`${BASE}/api/files?name=${encodeURIComponent(path.basename(full))}`, { method: "POST", headers: { "Content-Type": "application/octet-stream" }, body: fs.createReadStream(full), duplex: "half" });
  let f = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(f.error || `Stayember answered ${res.status}`);
  const live = process.stdout.isTTY;
  let shown = "";
  while (f.status === "reading") {
    if (live && f.progress !== shown) process.stdout.write(`\r\x1b[K${c.dim(`  ${f.name}: ${(shown = f.progress)}`)}`);
    await sleep(300);
    f = await api("GET", `/api/files/${f.id}`);
  }
  if (live) process.stdout.write("\r\x1b[K");
  const word = f.status === "read" ? c.green("✓ Read") : f.status === "partial" ? c.yellow("◐ Partly read") : c.red("✗ Couldn't read");
  out(`${word} ${f.name}${f.detail ? c.dim(` (${f.detail})`) : ""}`);
  for (const n of f.notes) out(c.dim(`  ${n}`));
  return f.id;
}

// Takes "--file <path>" (as often as needed) out of the arguments.
function takeFiles(args) {
  const files = [];
  const rest = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--file" || args[i] === "-f") files.push(args[++i] || "");
    else rest.push(args[i]);
  }
  return { files, rest };
}
async function addFiles(list) {
  const ids = [];
  for (const f of list) ids.push(await addFile(f));
  return ids;
}

async function cmdAsk(args) {
  const { files, rest } = takeFiles(args);
  const text = rest.join(" ").trim() || (files.length ? "" : await readStdin());
  if (!text && !files.length) return fail('Write a message, e.g. stayember ask "summarise this" --file report.pdf');
  await ensureServer();
  const r = await sendChat(text, undefined, { files: await addFiles(files) });
  if (!r.ok) process.exitCode = 1;
}

async function readStdin() {
  if (process.stdin.isTTY) return "";
  let s = "";
  for await (const ch of process.stdin) s += ch;
  return s.trim();
}

const REPL_HELP = `${c.bold("In chat")}
  just type        send a message (end a line with \\ to keep writing)
  /file <path>     attach any file to your next message
  /new             start a new chat
  /history         recent chats      /open <n>   continue chat n
  /status          main model, backups and cooldowns
  /use <account> [model]   change the main model
  /effort [level]  how hard the main model thinks (without a level: shows what it takes)
  /task <goal>     start a background task (keeps going when limits run out)
  /tasks           list tasks
  /quit            leave (background tasks keep running)`;

async function cmdChat(args) {
  await ensureServer();
  let conversationId = null;
  if (args[0] === "--last") {
    const st = await api("GET", "/api/state");
    conversationId = st.conversations[0]?.id || null;
  }
  const st = await api("GET", "/api/state");
  if (!Object.values(st.accounts).some((a) => a.connected)) {
    out(c.yellow("No AI account is connected yet. Run `stayember connect chatgpt` or `stayember connect claude` first."));
  }
  out(`${c.magenta("◆ Stayember")} ${c.dim(`v${VERSION}`)}  ${c.dim("type /help for commands, Ctrl+C to stop a reply")}`);
  if (conversationId) out(c.dim(`Continuing "${st.conversations[0].title}"`));

  const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: !!process.stdin.isTTY, historySize: 200 });
  let controller = null;
  let pending = [];
  let attachments = [];
  rl.on("SIGINT", () => {
    if (controller) controller.abort();
    else rl.close();
  });
  const prompt = () => rl.setPrompt(pending.length ? c.dim("… ") : c.green("you › "));
  prompt();
  rl.prompt();
  let busy = Promise.resolve();
  const handle = async (line) => {
    if (line.endsWith("\\")) {
      pending.push(line.slice(0, -1));
      return;
    }
    const text = [...pending, line].join("\n").trim();
    pending = [];
    if (!text) return;
    if (text.startsWith("/")) {
      const [cmd, ...rest] = text.slice(1).split(/\s+/);
      const arg = rest.join(" ");
      if (cmd === "quit" || cmd === "exit" || cmd === "q") return rl.close();
      if (cmd === "help") return out(REPL_HELP);
      if (cmd === "new") {
        conversationId = null;
        return out(c.dim("New chat."));
      }
      if (cmd === "file") {
        try {
          attachments.push(await addFile(arg));
          return out(c.dim("It goes with your next message."));
        } catch (e) {
          return fail(e.message);
        }
      }
      if (cmd === "history") return printHistory();
      if (cmd === "open") {
        const s = await api("GET", "/api/state");
        const conv = s.conversations[Number(arg) - 1];
        if (!conv) return fail("No chat with that number. See /history.");
        conversationId = conv.id;
        const full = await api("GET", `/api/conversations/${conv.id}`);
        for (const m of full.messages.slice(-4)) out(`${m.role === "user" ? c.green("you › ") : c.cyan(`● ${m.label || "AI"}\n`)}${m.content.length > 600 ? `${m.content.slice(0, 600)}…` : m.content}`);
        return out(c.dim(`Continuing "${conv.title}".`));
      }
      if (cmd === "status") return cmdStatus();
      if (cmd === "use") return cmdUse(rest);
      if (cmd === "effort") return cmdEffort(rest);
      if (cmd === "task") return cmdTask([arg], { watch: false });
      if (cmd === "tasks") return cmdTasks();
      return fail(`Unknown command /${cmd}. Type /help.`);
    }
    const files = attachments;
    attachments = [];
    controller = new AbortController();
    try {
      const r = await sendChat(text, conversationId, { signal: controller.signal, files });
      conversationId = r.conversationId;
    } catch (e) {
      if (e.name === "AbortError") out(c.dim("\n(stopped)"));
      else fail(e.message);
    } finally {
      controller = null;
    }
  };
  rl.on("line", (line) => {
    busy = busy.then(() => handle(line)).catch((e) => fail(e.message)).then(() => {
      if (rl.closed) return; // Node 24 throws when asked to prompt after /quit
      prompt();
      rl.prompt();
    });
  });
  await new Promise((resolve) => rl.on("close", resolve));
  await busy;
  out(c.dim("Bye. Background tasks keep running in Stayember."));
}

async function printHistory() {
  const st = await api("GET", "/api/state");
  if (!st.conversations.length) return out(c.dim("No chats yet."));
  st.conversations.slice(0, 15).forEach((cv, i) => out(`${c.dim(String(i + 1).padStart(2))}  ${cv.title.replace(/\s+/g, " ").trim()}`));
}

// ------------------------------------------------------------------ status & models
async function cmdStatus() {
  await ensureServer();
  const [st, { chain, autoBackups }] = await Promise.all([api("GET", "/api/state"), api("GET", "/api/chain?count=1")]);
  out(c.bold("Accounts"));
  for (const [p, a] of Object.entries(st.accounts)) {
    const short = Object.entries(ALIASES).find(([, v]) => v === p)?.[0];
    out(`  ${a.connected ? c.green("●") : c.dim("○")} ${a.name}${a.email ? c.dim(` (${a.email})`) : ""}${a.connected ? "" : c.dim(`  stayember connect ${short}`)}`);
  }
  out(c.bold("\nFailover chain") + c.dim(autoBackups ? "  (backups picked automatically)" : ""));
  if (!chain.length) out(c.dim("  Nothing yet. Connect an account first."));
  const usage = chainUsage(chain, soon);
  chain.forEach((t, i) => {
    const state = t.coolingUntil ? c.yellow(`${{ gone: "no longer free, next try", auth: "needs you to sign in again, next try", transient: "not answering, next try" }[t.coolingReason] || "out of usage, back"} in ${ago(t.coolingUntil - Date.now())} (${clock(t.coolingUntil)})`) : c.green("ready");
    out(`  ${i + 1}. ${t.active ? c.cyan("▶ ") : "  "}${t.label} ${c.dim(`[${t.role}]`)}  ${state}`);
    for (const l of usage[i]) out(`       ${l.percent >= NEARLY ? c.yellow(l.text) : c.dim(l.text)}`);
  });
  const active = st.tasks.filter((t) => ["queued", "running", "waiting"].includes(t.status));
  if (active.length) out(c.bold("\nTasks running: ") + active.length + c.dim("  (stayember tasks)"));
}

async function cmdModels(args) {
  await ensureServer();
  const st = await api("GET", "/api/state");
  const wanted = args[0] ? [providerOf(args[0])] : Object.keys(st.accounts).filter((p) => st.accounts[p].connected);
  if (wanted.includes(undefined)) return fail(`Unknown account "${args[0]}".`);
  if (!wanted.length) return out(c.dim("No account connected. Try `stayember connect chatgpt`."));
  for (const p of wanted) {
    try {
      const { models } = await api("GET", `/api/models?provider=${encodeURIComponent(p)}`);
      out(c.bold(st.accounts[p]?.name || p));
      for (const m of models.slice(0, 40)) out(`  ${m.id}${m.name && m.name !== m.id ? c.dim(`  ${m.name}`) : ""}`);
    } catch (e) {
      fail(`${p}: ${e.message}`);
    }
  }
}

async function cmdUse(args) {
  const provider = providerOf(args[0]);
  if (!provider) return fail("Say which account: stayember use chatgpt|claude|gemini|claude-api|glm|gpt-oss|local [model]");
  await ensureServer();
  const st = await api("POST", "/api/primary", { provider, model: args[1] || null, name: args[1] || null });
  out(`${c.green("✓")} Main model: ${st.accounts[provider].name}${args[1] ? ` ${args[1]}` : ""}`);
}

async function cmdEffort(args) {
  await ensureServer();
  const main = async () => (await api("GET", "/api/chain")).chain.find((t) => t.role === "main");
  let t = await main();
  if (!t) return fail("Connect a model first, for example: stayember connect gemini");
  if (!t.levels.length) return out(`${t.label} has no effort setting`);
  if (args[0]) {
    const level = args[0].toLowerCase();
    if (level !== "default" && !t.levels.includes(level)) return fail(`${t.label} takes: default, ${t.levels.join(", ")}`);
    await api("POST", "/api/settings", { effort: { provider: t.provider, level: level === "default" ? "" : level } });
    t = await main();
  }
  out(`${args[0] ? c.green("✓ ") : ""}${t.label} ${t.levels.includes("on") ? "thinking" : "effort"}: ${t.effort || "default (the model's own setting)"}`);
  if (!args[0]) out(c.dim(`  Choose from: default, ${t.levels.join(", ")}`));
}

// ------------------------------------------------------------------ connecting
async function waitFor(check, { every = 2000, minutes = 10 } = {}) {
  const end = Date.now() + minutes * 60_000;
  while (Date.now() < end) {
    if (await check()) return true;
    await sleep(every);
  }
  return false;
}

async function connectWithBrowser(provider, urlPath, label) {
  const { url } = await api("POST", urlPath);
  out(`Opening your browser to sign in to ${label}. If it doesn't open, go to:\n${c.cyan(url)}`);
  openBrowser(url);
  out(c.dim("Waiting for you to finish signing in… (Ctrl+C to stop)"));
  const ok = await waitFor(async () => (await api("GET", "/api/state")).accounts[provider].connected);
  if (!ok) return fail("Didn't hear back from the sign-in. Try again.");
  out(`${c.green("✓")} ${label} connected.`);
}

async function cmdConnect(args) {
  const provider = providerOf(args[0]);
  if (!provider) {
    return out(`Connect an account:
  stayember connect chatgpt      sign in with ChatGPT (needs Plus or Pro)
  stayember connect claude       use your Claude plan through Claude Code
  stayember connect gemini       paste a free Gemini key
  stayember connect claude-api   paste a Claude API key
  stayember connect free         free backup models (no account needed)
  stayember connect glm          GLM 4.7 Flash, free (Z.ai account)
  stayember connect gpt-oss      GPT-OSS 120B, free (Groq account)
  stayember connect openrouter   more free models (one Authorize click)
  stayember connect local        free model on this computer`);
  }
  await ensureServer();
  if (provider === "openai") {
    out(c.dim("This needs a ChatGPT Plus or Pro plan. OpenAI doesn't allow it with the Free or Go plan"));
    return connectWithBrowser("openai", "/api/connect/openai", "ChatGPT");
  }
  if (provider === "online") {
    out(`Free backup models, no account or sign-up needed:
  • Free online model (GPT-6 Luna): about 100 replies a day on this internet
    connection, one every 45 seconds, shorter replies. Run by Pollinations, a free
    service; your messages go there only when your main plan is out.`);
    if (!args.includes("-y") && !(await yes("Turn it on?"))) return out("Okay, not now.");
    try {
      await api("POST", "/api/free/online/connect");
      out(`${c.green("✓")} Free online model is on. Stayember switches to it by itself when your plan runs out.`);
    } catch (e) {
      fail(e.message);
      const st = await api("GET", "/api/state");
      if (!st.accounts.local.connected && !args.includes("-y") && (await yes("Add the free model on this computer instead (unlimited, offline, one-time 2 GB download)?"))) {
        process.exitCode = 0;
        return setupLocal();
      }
      return;
    }
    const st = await api("GET", "/api/state");
    if (!st.accounts.local.connected && !args.includes("-y") && (await yes("Also add a free model on this computer (unlimited, offline, one-time 2 GB download)?"))) return setupLocal();
    return;
  }
  if (provider === "openrouter") {
    const key = args.find((a) => a.startsWith("sk-"));
    if (!key) return connectWithBrowser("openrouter", "/api/connect/openrouter", "OpenRouter");
    await api("POST", "/api/connect/key", { provider, key });
    return out(`${c.green("✓")} Connected.`);
  }
  if (["gemini", "zai", "groq"].includes(provider)) {
    const where = { gemini: "https://accounts.google.com/AccountChooser?continue=https%3A%2F%2Faistudio.google.com%2Fapikey", zai: "https://z.ai/manage-apikey/apikey-list", groq: "https://console.groq.com/keys" }[provider];
    let key = args[1];
    if (!key) {
      out(`Opening ${c.cyan(where)}\nSign in there with your Google account, create a key and copy it.`);
      openBrowser(where);
      key = await ask("Paste the key: ", { hidden: true });
    }
    out(c.dim("Checking that it answers…"));
    await api("POST", "/api/free/connect", { provider, key });
    return out(`${c.green("✓")} Connected. Stayember switches to it by itself when your plan runs out.`);
  }
  if (provider === "anthropic") {
    out(c.dim("Get a key at https://console.anthropic.com/settings/keys"));
    const key = args[1] || (await ask("Paste the key: ", { hidden: true }));
    await api("POST", "/api/connect/key", { provider, key });
    return out(`${c.green("✓")} Connected.`);
  }
  if (provider === "claude-code") return connectClaude();
  if (provider === "local") return setupLocal();
}

async function connectClaude() {
  const tryConnect = async () => {
    try {
      await api("POST", "/api/connect/claude-code");
      return { ok: true };
    } catch (e) {
      if (e.status === 409) return { step: e.data.step, message: e.message };
      throw e;
    }
  };
  let r = await tryConnect();
  if (r.step === "install") {
    out(r.message);
    if (!(await yes("Install Claude Code now (free, from npm)?"))) return out("Okay, not installed.");
    out(c.dim("Installing Claude Code… this takes a minute."));
    await api("POST", "/api/connect/claude-code/install");
    r = await tryConnect();
  }
  if (r.step === "login") {
    const { url } = await api("POST", "/api/connect/claude-code/login");
    out("Sign in with your Claude account in the browser." + (url ? `\nIf it doesn't open, go to:\n${c.cyan(url)}` : ""));
    if (url) openBrowser(url);
    out(c.dim("Waiting for you to finish signing in… (Ctrl+C to stop)"));
    const ok = await waitFor(async () => (r = await tryConnect()).ok, { every: 3000 });
    if (!ok) return fail("Didn't finish signing in. Try again.");
  }
  if (r.ok) out(`${c.green("✓")} Claude connected. Stayember uses your plan through Claude Code.`);
  else fail(r.message);
}

async function setupLocal() {
  let { local } = await api("POST", "/api/free/local/setup");
  let last = "";
  while (!["done", "error"].includes(local.phase)) {
    const line = `${local.message || local.phase}${local.percent != null ? ` ${local.percent}%` : ""}`;
    if (line !== last) {
      if (process.stdout.isTTY) process.stdout.write(`\r\x1b[2K${c.dim(line)}`);
      else out(line);
      last = line;
    }
    await sleep(1000);
    ({ local } = await api("GET", "/api/free/status"));
  }
  if (process.stdout.isTTY) process.stdout.write("\r\x1b[2K");
  if (local.phase === "done") out(`${c.green("✓")} ${local.message}`);
  else fail(local.message);
}

async function cmdDisconnect(args) {
  const provider = providerOf(args[0]);
  if (!provider) return fail("Say which account, e.g. stayember disconnect gemini");
  await ensureServer();
  await api("POST", "/api/disconnect", { provider });
  out(`${c.green("✓")} Disconnected.`);
}

// ------------------------------------------------------------------ tasks
const STATUS_LOOK = {
  queued: c.dim("queued"), running: c.cyan("running"), waiting: c.yellow("waiting"),
  paused: c.dim("paused"), done: c.green("done"), failed: c.red("failed"),
};

async function findTask(ref) {
  if (!ref) throw new Error("Say which task (its number or id from `stayember tasks`).");
  const { tasks } = await api("GET", "/api/state");
  const t = /^\d{1,3}$/.test(ref) ? tasks[Number(ref) - 1] : tasks.find((x) => x.id.startsWith(ref));
  if (!t) throw new Error(`No task "${ref}". See \`stayember tasks\`.`);
  return t;
}

async function cmdTasks() {
  await ensureServer();
  const { tasks } = await api("GET", "/api/state");
  if (!tasks.length) return out(c.dim('No tasks yet. Start one: stayember task "write a market report on …"'));
  tasks.slice(0, 20).forEach((t, i) => {
    const prog = t.total ? ` ${t.done}/${t.total}` : "";
    out(`${c.dim(String(i + 1).padStart(2))}  ${STATUS_LOOK[t.status] || t.status}${prog}  ${t.goal.split("\n")[0].slice(0, 70)}`);
    if (t.status === "waiting" && t.nextTryAt) out(c.dim(`      every model is out; continues at ${clock(t.nextTryAt)}`));
    else if (t.last && t.status !== "done") out(c.dim(`      ${t.last.text}${t.last.model ? ` (${t.last.model})` : ""}`));
  });
}

async function cmdTask(args, { watch = true } = {}) {
  const { files, rest } = takeFiles(args);
  const goal = rest.join(" ").trim() || (await readStdin());
  if (!goal) return fail('Describe the task, e.g. stayember task "plan a 7-day trip to Goa"');
  await ensureServer();
  const { task } = await api("POST", "/api/tasks", { goal, files: await addFiles(files) });
  out(`${c.green("✓")} Task started ${c.dim(task.id.slice(0, 8))}. It keeps running in Stayember even if you close this window.`);
  if (watch) await watchTask(task.id);
  else out(c.dim(`Follow it with: stayember watch ${task.id.slice(0, 8)}`));
}

// Everyone who wrote a part, in order.
const wrote = (x) => (x.continuedFrom ? `${x.continuedFrom} → ${x.model}` : x.model);

async function watchTask(id) {
  let seen = 0;
  let stop = false;
  const onInt = () => (stop = true);
  process.once("SIGINT", onInt);
  try {
    while (!stop) {
      const t = await api("GET", `/api/tasks/${id}`);
      for (const entry of t.log.slice(seen)) {
        const handoff = /mid-reply|took over|continued on|No model can answer|out of usage|Retrying on another/.test(entry.text);
        out(`${c.dim(clock(entry.at))} ${handoff ? c.yellow(entry.text) : entry.text}${entry.model ? c.dim(`  · ${entry.model}`) : ""}`);
      }
      seen = t.log.length;
      if (t.status === "done") {
        out(`\n${c.bold("Result")}${t.result?.model ? c.dim(`  (written by ${wrote(t.result)})`) : ""}\n`);
        out(t.result?.content || "");
        if (t.file) out(c.dim(`\nSaved to ${t.file}`));
        return;
      }
      if (t.status === "failed") return fail(t.error || "The task failed. `stayember resume` tries again.");
      if (t.status === "paused") return out(c.dim("Paused. `stayember resume` continues it."));
      await sleep(1000);
    }
    out(c.dim(`\nStopped watching. The task keeps running: stayember watch ${id.slice(0, 8)}`));
  } finally {
    process.removeListener("SIGINT", onInt);
  }
}

async function cmdShow(args) {
  await ensureServer();
  const t = await api("GET", `/api/tasks/${(await findTask(args[0])).id}`);
  out(`${c.bold(t.goal)}\n${STATUS_LOOK[t.status] || t.status}\n`);
  t.steps.forEach((s, i) => out(`${s.status === "done" ? c.green("✓") : c.dim("○")} ${i + 1}. ${s.title}${s.model ? c.dim(`  · ${wrote(s)}`) : ""}`));
  if (t.result) out(`\n${c.bold("Result")}\n${t.result.content}`);
  if (t.file) out(c.dim(`\nSaved to ${t.file}`));
}

async function cmdTaskAction(action, args) {
  await ensureServer();
  const t = await findTask(args[0]);
  if (action === "delete" && !args.includes("-y") && !(await yes(`Delete the task "${t.goal.slice(0, 50)}" and its work?`))) return out("Kept it.");
  await api("POST", `/api/tasks/${t.id}`, { action });
  out(`${c.green("✓")} ${action === "pause" ? "Paused" : action === "resume" ? "Resumed" : "Deleted"}.`);
}

// ------------------------------------------------------------------ import & serve
async function cmdImport(args) {
  const file = args[0];
  if (!file) return fail("Give the ChatGPT or Claude export file: stayember import export.zip");
  const { parseExport, readZipText } = await import("../public/importer.js");
  const buf = fs.readFileSync(file);
  const text = file.toLowerCase().endsWith(".zip") ? await readZipText(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength)) : buf.toString("utf8");
  const { source, conversations } = parseExport(JSON.parse(text));
  await ensureServer();
  const r = await api("POST", "/api/import", { conversations });
  out(`${c.green("✓")} Imported ${r.added ?? conversations.length} chats from ${source}.` + (r.skipped ? c.dim(` ${r.skipped} were already there.`) : ""));
}

async function cmdStop() {
  if (!(await running())) return out("Stayember isn't running.");
  const { tasks } = await api("GET", "/api/state");
  const busy = tasks.filter((t) => ["queued", "running", "waiting"].includes(t.status)).length;
  if (busy && !(await yes(`${busy} task(s) are still going and will pause until Stayember starts again. Stop Stayember?`))) return out("Kept it running.");
  await api("POST", "/api/shutdown");
  out(`${c.green("✓")} Stayember stopped. Tasks pick up where they were next time it starts.`);
}

async function cmdServe() {
  if (await running()) return out(`Stayember is already running at ${BASE}`);
  const { createApp } = await import("../src/server.js");
  const app = createApp({ port: PORT, onShutdown: () => process.exit(0) });
  const p = await app.listen(PORT);
  out(`Stayember is running at http://127.0.0.1:${p}. Keep this window open, or just use \`stayember\` (it starts Stayember by itself).`);
}

const HELP = `${c.magenta("◆ Stayember")} ${c.dim(`v${VERSION}`)}: keeps your AI work going when a plan's limit runs out.

${c.bold("Work in a folder")}
  stayember                         start working in the folder you are in: it reads files,
                                    and asks before it changes one or runs a command
  stayember "fix the login page"    the same, starting with that request
  stayember -c                      carry on with your latest work in this folder
  stayember pickup                  carry on a Claude Code session that stopped, for example
                                    because your plan ran out

${c.bold("Chat")}
  stayember chat [--last]           chat without touching files; --last continues your latest chat
  stayember ask "question"          one reply and exit (also reads from a pipe)
  stayember ask "question" --file report.pdf     any type of file; repeat --file for more

${c.bold("Tasks that keep going by themselves")}
  stayember task "goal"             start a background task and follow it (--file works here too)
  stayember tasks                   list tasks
  stayember watch <n>               follow task n       stayember show <n>   steps and result
  stayember pause|resume|delete <n>

${c.bold("Accounts and models")}
  stayember connect <chatgpt|claude|gemini|claude-api|free|local|glm|gpt-oss|openrouter>
  stayember disconnect <account>
  stayember status                  failover chain and cooldowns
  stayember models [account]        models you can use
  stayember use <account> [model]   set the main model
  stayember effort [level]          how hard the main model thinks; on its own, shows its levels

${c.bold("Other")}
  stayember import <export.zip>     bring chats over from ChatGPT or Claude
  stayember app                     open the Stayember app in the browser
  stayember serve                   run Stayember in this window
  stayember stop                    stop Stayember running in the background
  stayember update                  get the newest version
  stayember uninstall               remove Stayember (your chats are kept)`;

const startWork = (args, more = {}) => cmdWork(args, { ...more, api, base: BASE, ensureServer, c, out, fail, version: VERSION, clock, soon, commands: { status: cmdStatus, use: cmdUse, effort: cmdEffort, models: cmdModels } });

async function main(argv) {
  const [cmd = "work", ...args] = argv;
  switch (cmd) {
    case "work": return startWork(args);
    case "-c": case "--continue": return startWork(argv);
    case "pickup": return startWork(args, { pickup: true });
    case "chat": return cmdChat(args);
    case "ask": return cmdAsk(args);
    case "status": return cmdStatus();
    case "models": return cmdModels(args);
    case "use": return cmdUse(args);
    case "effort": return cmdEffort(args);
    case "connect": return cmdConnect(args);
    case "disconnect": return cmdDisconnect(args);
    case "task": return cmdTask(args.filter((a) => a !== "--no-watch"), { watch: !args.includes("--no-watch") });
    case "tasks": return cmdTasks();
    case "watch": await ensureServer(); return watchTask((await findTask(args[0])).id);
    case "show": return cmdShow(args);
    case "pause": case "resume": case "delete": return cmdTaskAction(cmd, args);
    case "import": return cmdImport(args);
    case "serve": return cmdServe();
    case "stop": return cmdStop();
    case "app": await ensureServer(); openBrowser(BASE); return out(BASE);
    // The installed command handles these itself, before Node.js starts (installer/install.ps1).
    case "update": case "uninstall": return fail(`This copy of Stayember runs from ${ROOT} and wasn't added by the install command, so ${cmd} it there yourself.`);
    case "help": case "--help": case "-h": return out(HELP);
    case "version": case "--version": case "-v": return out(VERSION);
    default:
      if (/\s/.test(cmd)) return startWork(argv); // stayember "fix the login page"
      return fail(`Unknown command "${cmd}". Run stayember help. To start work with a request, put it in quotes: stayember "${argv.join(" ")}"`);
  }
}

main(process.argv.slice(2)).catch((e) => fail(e.cause?.code === "ECONNREFUSED" ? `Stayember isn't running on ${BASE}.` : e.message));
