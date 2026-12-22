// Built-in free model that runs on the user's own computer through Ollama
// (https://ollama.com). No key, no account, no daily limit and nothing leaves the
// computer. Stayember sets it up by itself: installs Ollama if it's missing (Windows),
// starts it, and downloads one small open model sized to the computer's memory.
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ProviderError } from "../errors.js";
import { streamChatCompletions } from "./chatcompletions.js";
import { errorFromResponse } from "../errors.js";
import { tokens } from "../files/prompt.js";

export const supportsTools = true;
const isWin = process.platform === "win32";
const BASE = (process.env.OLLAMA_HOST && !process.env.OLLAMA_HOST.startsWith("0.0.0.0") ? `http://${process.env.OLLAMA_HOST.replace(/^https?:\/\//, "")}` : "http://127.0.0.1:11434").replace(/\/$/, "");

// Small open models that run on an ordinary laptop. Bigger memory, bigger model.
export const CHOICES = [
  { id: "qwen3:4b-instruct", name: "Qwen3 4B", sizeGb: 2.5, minRamGb: 12 },
  { id: "llama3.2:3b", name: "Llama 3.2 3B", sizeGb: 2.0, minRamGb: 6 },
  { id: "llama3.2:1b", name: "Llama 3.2 1B", sizeGb: 1.3, minRamGb: 0 },
];

export function pickModel(totalRamGb, installed = []) {
  // Reuse a suitable model the user already has, so nothing new is downloaded.
  for (const c of CHOICES) if (installed.includes(c.id) && totalRamGb >= c.minRamGb) return c;
  return CHOICES.find((c) => totalRamGb >= c.minRamGb) || CHOICES[CHOICES.length - 1];
}

async function getJson(url, fetchImpl, ms = 3000) {
  const res = await fetchImpl(url, { signal: AbortSignal.timeout(ms) });
  if (!res.ok) throw new Error(`${res.status}`);
  return res.json();
}

export async function running({ fetchImpl = fetch } = {}) {
  try {
    await getJson(`${BASE}/api/version`, fetchImpl);
    return true;
  } catch {
    return false;
  }
}

export async function installedModels({ fetchImpl = fetch } = {}) {
  const body = await getJson(`${BASE}/api/tags`, fetchImpl);
  return (body.models || []).map((m) => m.name || m.model);
}

function ollamaPaths() {
  const list = ["ollama"];
  if (isWin && process.env.LOCALAPPDATA) list.unshift(path.join(process.env.LOCALAPPDATA, "Programs", "Ollama", "ollama.exe"));
  if (process.platform === "darwin") list.push("/Applications/Ollama.app/Contents/Resources/ollama", "/usr/local/bin/ollama");
  return list;
}

function runQuiet(bin, args, { spawnImpl = spawn, timeoutMs = 15 * 60_000 } = {}) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawnImpl(bin, args, { shell: isWin && !bin.endsWith(".exe"), windowsHide: true, stdio: "ignore" });
    } catch {
      return resolve(-1);
    }
    const timer = setTimeout(() => child.kill(), timeoutMs);
    child.on("error", () => (clearTimeout(timer), resolve(-1)));
    child.on("close", (code) => (clearTimeout(timer), resolve(code)));
  });
}

function startServer({ spawnImpl = spawn } = {}) {
  for (const bin of ollamaPaths()) {
    if (bin.includes(path.sep) && !fs.existsSync(bin)) continue;
    try {
      const child = spawnImpl(bin, ["serve"], { detached: true, stdio: "ignore", windowsHide: true, shell: isWin && !bin.endsWith(".exe") });
      child.on("error", () => {});
      child.unref?.();
      return true;
    } catch {}
  }
  return false;
}

async function waitRunning(opts, seconds = 60, sleep = (ms) => new Promise((r) => setTimeout(r, ms))) {
  for (let i = 0; i < seconds; i++) {
    if (await running(opts)) return true;
    await sleep(1000);
  }
  return false;
}

async function install(opts, report) {
  if (!isWin) {
    throw new ProviderError(
      "other",
      process.platform === "darwin"
        ? "Install Ollama from ollama.com/download (one click), open it once, then press Set up again."
        : "Install Ollama with: curl -fsSL https://ollama.com/install.sh | sh  then press Set up again.",
      { provider: "local" },
    );
  }
  report({ phase: "installing", message: "Installing Ollama (free, open source)…" });
  // winget is built into Windows 10 and 11. If it's missing, use Ollama's own installer.
  const viaWinget = await runQuiet("winget", ["install", "-e", "--id", "Ollama.Ollama", "--silent", "--accept-package-agreements", "--accept-source-agreements"], opts);
  if (viaWinget === 0) return;
  const fetchImpl = opts.fetchImpl || fetch;
  const file = path.join(os.tmpdir(), "OllamaSetup.exe");
  const res = await fetchImpl("https://ollama.com/download/OllamaSetup.exe");
  if (!res.ok) throw new ProviderError("other", `Couldn't download Ollama (${res.status}).`, { provider: "local" });
  fs.writeFileSync(file, Buffer.from(await res.arrayBuffer()));
  const code = await runQuiet(file, ["/VERYSILENT", "/NORESTART", "/SUPPRESSMSGBOXES"], opts);
  if (code !== 0) throw new ProviderError("other", "Ollama's installer didn't finish. Install it from ollama.com/download, then press Set up again.", { provider: "local" });
}

async function pull(model, { fetchImpl = fetch } = {}, report) {
  const res = await fetchImpl(`${BASE}/api/pull`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ model, stream: true }) });
  if (!res.ok) throw new ProviderError("other", `Couldn't download the model (${res.status}).`, { provider: "local" });
  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
  let buf = "";
  const layers = new Map(); // digest -> { total, completed }, for one overall percentage
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += value;
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line) continue;
      let ev;
      try {
        ev = JSON.parse(line);
      } catch {
        continue;
      }
      if (ev.error) throw new ProviderError("other", `Couldn't download the model: ${ev.error}`, { provider: "local" });
      if (ev.total) {
        layers.set(ev.digest || "x", { total: ev.total, completed: ev.completed || 0 });
        let total = 0;
        let got = 0;
        for (const l of layers.values()) (total += l.total), (got += l.completed);
        report({ phase: "downloading", pct: Math.round((got / total) * 100), message: `Downloading ${model} (${(total / 2 ** 30).toFixed(1)} GB)…` });
      }
    }
  }
}

// Gets a local model ready. report() receives { phase, pct?, message }.
export async function setup(report = () => {}, opts = {}) {
  const totalRamGb = (opts.totalmem || os.totalmem)() / 2 ** 30;
  report({ phase: "checking", message: "Checking this computer…" });
  if (!(await running(opts))) {
    startServer(opts);
    if (!(await waitRunning(opts, 8, opts.sleep))) {
      await install(opts, report);
      report({ phase: "starting", message: "Starting Ollama…" });
      if (!(await waitRunning(opts, 20, opts.sleep))) startServer(opts);
      if (!(await waitRunning(opts, 60, opts.sleep))) {
        throw new ProviderError("other", "Ollama is installed but didn't start. Open Ollama from the Start menu, then press Set up again.", { provider: "local" });
      }
    }
  }
  const have = await installedModels(opts).catch(() => []);
  const choice = pickModel(totalRamGb, have);
  if (!have.includes(choice.id)) await pull(choice.id, opts, report);
  return { model: choice.id, name: choice.name };
}

export async function listModels() {
  return CHOICES.map(({ id, name }) => ({ id, name }));
}

// Ollama silently drops the start of a prompt that is longer than the model's memory
// setting (often 4,096 tokens). Long prompts ask for enough memory instead.
function toOllama({ role, content, tool_calls }) {
  const args = (s) => {
    try {
      return JSON.parse(s || "{}");
    } catch {
      return {};
    }
  };
  return { role, content: content ?? "", ...(tool_calls?.length ? { tool_calls: tool_calls.map((tc) => ({ function: { name: tc.function.name, arguments: args(tc.function.arguments) } })) } : {}) };
}

async function* streamLong(model, messages, tools, numCtx, { fetchImpl = fetch, signal } = {}) {
  const res = await fetchImpl(`${BASE}/api/chat`, {
    method: "POST",
    signal,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ model, stream: true, messages: messages.map(toOllama), ...(tools?.length ? { tools } : {}), options: { num_ctx: numCtx } }),
  });
  if (!res.ok) throw await errorFromResponse(res, "local");
  const decoder = new TextDecoder();
  let buf = "";
  let finish = null;
  let calls = 0;
  for await (const chunk of res.body) {
    buf += decoder.decode(chunk, { stream: true });
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line) continue;
      const ev = JSON.parse(line);
      if (ev.error) throw new ProviderError("other", ev.error, { provider: "local" });
      if (ev.message?.content) yield { type: "text", text: ev.message.content };
      for (const tc of ev.message?.tool_calls || []) {
        yield { type: "tool", index: calls++, id: `call_${crypto.randomUUID().slice(0, 12)}`, name: tc.function?.name, arguments: JSON.stringify(tc.function?.arguments ?? {}) };
      }
      if (ev.done) finish = ev.done_reason || "stop";
    }
  }
  if (!finish) throw new ProviderError("transient", "The reply was cut off.", { provider: "local" });
  yield { type: "finish", reason: finish === "length" ? "length" : calls ? "tool_calls" : "stop" };
}

export async function* stream(account, req, opts = {}) {
  try {
    const need = req.messages.reduce((n, m) => n + (typeof m.content === "string" ? tokens(m.content) : 0) + (m.tool_calls ? tokens(JSON.stringify(m.tool_calls)) : 0), req.tools?.length ? tokens(JSON.stringify(req.tools)) : 0);
    if (need > 2500 || req.work) return yield* streamLong(req.model || account.model, req.messages, req.tools, Math.min(16_384, Math.ceil((need * 1.2 + 2000) / 1024) * 1024), opts);
    yield* streamChatCompletions({ url: `${BASE}/v1/chat/completions`, key: "", provider: "local", ...req, model: req.model || account.model }, opts);
  } catch (e) {
    if (e instanceof ProviderError) throw e;
    if (opts.signal?.aborted) throw e;
    // Ollama isn't running (computer restarted, app closed): start it for next time.
    startServer(opts);
    throw new ProviderError("transient", "The model on this computer isn't running yet. Starting it.", { provider: "local" });
  }
}
