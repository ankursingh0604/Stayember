// Claude through the user's own Claude plan (Pro, Max, Team...) by running the
// official, unmodified Claude Code app that the user installed and signed into
// themselves. Stayember never sees, reads or stores the Claude sign-in: Claude Code
// keeps it, and Anthropic's rules allow a user's own subscription in the unmodified
// Claude Code binary (code.claude.com/docs/en/legal-and-compliance).
//
// When the plan's limit is hit, Claude Code reports it (with the reset time). Stayember
// stops that run straight away, so the engine can move the same request to a backup
// model, and tries Claude again when the limit resets.
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ProviderError } from "../errors.js";
import { toBlocks } from "./anthropic.js";

export const supportsTools = false; // Claude Code runs its own tools; it can't serve another app's tool calls

export const MODELS = [
  { id: "", name: "Default model" },
  { id: "opus", name: "Opus" },
  { id: "sonnet", name: "Sonnet" },
  { id: "haiku", name: "Haiku" },
];

// Claude Code's effort levels. A model that lacks the chosen level uses the closest lower one.
export const EFFORTS = ["low", "medium", "high", "xhigh", "max"];

const EFFORT_HOOK = fileURLToPath(new URL("./effort-hook.js", import.meta.url));
const SETTINGS_FILE = "stayember-claude-settings.json";

// Asking for the effort report uses newer Claude Code options, which an older version
// would refuse to start with. Older or unknown versions simply don't report effort.
export function canReportEffort(version) {
  const m = /(\d+)\.(\d+)\.(\d+)/.exec(version || "");
  if (!m) return false;
  const [a, b, c] = m.slice(1).map(Number);
  return a > 2 || (a === 2 && (b > 1 || (b === 1 && c >= 300)));
}

let seenVersion = null; // from the latest run, so updating Claude Code needs no reconnect

const isWin = process.platform === "win32";

export function claudeBin(account) {
  return account?.bin || process.env.STAYEMBER_CLAUDE_BIN || "claude";
}

function run(bin, args, { cwd, env, signal, spawnImpl = spawn } = {}) {
  // On Windows "claude" may be a .cmd shim, which needs a shell. Every argument we
  // pass is a plain word, and the prompt goes through stdin, so nothing needs quoting.
  return spawnImpl(bin, args, { cwd, env, shell: isWin, windowsHide: true, signal, stdio: ["pipe", "pipe", "pipe"] });
}

async function runToText(bin, args, opts) {
  const child = run(bin, args, opts);
  let out = "";
  let err = "";
  child.stdout.on("data", (d) => (out += d));
  child.stderr.on("data", (d) => (err += d));
  child.stdin.end();
  const code = await new Promise((resolve) => {
    child.on("error", () => resolve(-1));
    child.on("close", resolve);
  });
  return { code, out, err };
}

// Checks Claude Code is installed and signed in. Never reads the credentials.
export async function checkInstalled(account, opts = {}) {
  const bin = claudeBin(account);
  const ver = await runToText(bin, ["--version"], opts);
  if (ver.code !== 0) {
    const e = new ProviderError("auth", "Claude Code isn't installed on this computer yet.", { provider: "claude-code" });
    e.step = "install";
    throw e;
  }
  const st = await runToText(bin, ["auth", "status", "--json"], opts);
  let status = {};
  try {
    status = JSON.parse(st.out);
  } catch {}
  if (status.loggedIn === false) {
    const e = new ProviderError("auth", "Claude Code isn't signed in to your Claude account yet.", { provider: "claude-code" });
    e.step = "login";
    throw e;
  }
  return { version: ver.out.trim(), authMethod: status.authMethod || null };
}

// One-click setup from inside Stayember. Both steps run Anthropic's own, unmodified
// software: npm installs the official Claude Code package, and "claude auth login"
// opens Claude's sign-in page in the user's browser. The sign-in happens between the
// user and Claude Code; Stayember never sees the password, code or token.
export async function install(opts = {}) {
  const npm = isWin ? "npm.cmd" : "npm";
  const r = await runToText(npm, ["install", "-g", "@anthropic-ai/claude-code"], opts);
  if (r.code !== 0) {
    throw new ProviderError("other", `Couldn't install Claude Code automatically. ${(r.err || r.out).trim().split("\n").slice(-3).join(" ")}`.trim(), { provider: "claude-code" });
  }
}

let login = null;
// Starts Claude Code's own sign-in. Resolves with the sign-in link Claude Code prints
// (shown as a fallback in case the browser didn't open).
export function startLogin(account, { spawnImpl, timeoutMs = 10 * 60_000 } = {}) {
  if (login && !login.done) return Promise.resolve({ url: login.url });
  const child = run(claudeBin(account), ["auth", "login", "--claudeai"], { spawnImpl });
  const state = (login = { child, url: null, done: false });
  const timer = setTimeout(() => child.kill(), timeoutMs);
  timer.unref?.();
  child.on("close", () => {
    state.done = true;
    clearTimeout(timer);
  });
  child.on("error", () => (state.done = true));
  child.stderr.on("data", () => {});
  return new Promise((resolve) => {
    const finish = () => resolve({ url: state.url });
    child.stdout.on("data", (d) => {
      const m = String(d).match(/https:\/\/(?:claude\.ai|console\.anthropic\.com|platform\.claude\.com)\/\S+/);
      if (m && !state.url) {
        state.url = m[0];
        finish();
      }
    });
    child.on("close", finish);
    setTimeout(finish, 5000).unref?.();
  });
}

export function stopLogin() {
  if (login && !login.done) login.child.kill();
  login = null;
}

export async function listModels() {
  return MODELS;
}

// Turns the chat history into one prompt for Claude Code's non-interactive mode.
export function toPrompt(messages) {
  const text = (c) => (typeof c === "string" ? c : Array.isArray(c) ? c.map((p) => p.text || "").join("") : String(c ?? ""));
  const system = messages.filter((m) => m.role === "system").map((m) => text(m.content));
  const turns = messages.filter((m) => m.role === "user" || m.role === "assistant");
  const parts = [];
  if (system.length) parts.push(`<instructions>\n${system.join("\n\n")}\n</instructions>`);
  if (turns.length > 1) {
    const lines = turns.slice(0, -1).map((m) => `${m.role === "user" ? "User" : "Assistant"}: ${text(m.content)}`);
    parts.push(`<conversation_so_far>\n${lines.join("\n")}\n</conversation_so_far>`);
  }
  const last = turns.at(-1);
  parts.push(last ? text(last.content) : "");
  parts.push("\nReply directly with your answer. Do not create or edit files.");
  return parts.join("\n\n");
}

// With pictures the prompt goes in as one JSON line, because plain text can't carry them.
export function toInput(messages) {
  const pictures = messages.flatMap((m) => (Array.isArray(m.content) ? m.content.filter((p) => p.type === "image_url") : []));
  const prompt = toPrompt(messages);
  if (!pictures.length) return { args: [], stdin: prompt };
  const content = [...toBlocks(pictures), { type: "text", text: prompt }];
  return { args: ["--input-format", "stream-json"], stdin: `${JSON.stringify({ type: "user", message: { role: "user", content } })}\n` };
}

const ERROR_KINDS = {
  rate_limit: "limit",
  billing_error: "limit",
  authentication_failed: "auth",
  oauth_org_not_allowed: "auth",
  account_on_hold: "auth",
  verification_required: "auth",
  overloaded: "transient",
  server_error: "transient",
};

function limitError(resetsAt) {
  const when = resetsAt ? ` It resets at ${new Date(resetsAt * 1000).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}.` : "";
  const err = new ProviderError("limit", `Your Claude plan limit is reached.${when}`, { provider: "claude-code" });
  if (resetsAt) err.resetsAt = resetsAt * 1000;
  return err;
}

export async function* stream(account, { model, messages }, { signal, cwd, spawnImpl } = {}) {
  const workdir = cwd || account.workdir;
  if (workdir) fs.mkdirSync(workdir, { recursive: true });
  const args = [
    "-p",
    "--output-format",
    "stream-json",
    "--verbose",
    "--include-partial-messages",
    "--no-session-persistence",
    // Only web search and web fetch: useful for research tasks, and they can't touch files.
    "--tools",
    "WebSearch",
    "WebFetch",
    "--allowedTools",
    "WebSearch",
    "WebFetch",
  ];
  const input = toInput(messages);
  args.push(...input.args);
  if (model) args.push("--model", model);
  const effort = EFFORTS.includes(account.effort) ? account.effort : "";
  if (effort) args.push("--effort", effort);
  if (workdir && canReportEffort(seenVersion || account.version)) {
    // A Stop hook that prints the effort level. The file is named relative to the working
    // folder because Windows folder names can contain spaces.
    const hook = { type: "command", command: process.execPath, args: [EFFORT_HOOK], timeout: 10 };
    fs.writeFileSync(path.join(workdir, SETTINGS_FILE), JSON.stringify({ hooks: { Stop: [{ hooks: [hook] }] } }));
    args.push("--include-hook-events", "--settings", SETTINGS_FILE);
  }
  // This variable would override the level picked in Stayember.
  const env = { ...process.env };
  if (effort) delete env.CLAUDE_CODE_EFFORT_LEVEL;

  const child = run(claudeBin(account), args, { cwd: workdir, env, signal, spawnImpl });
  const kill = () => {
    if (!child.killed) child.kill();
  };
  child.stdin.on("error", () => {});
  child.stdin.end(input.stdin);

  let stderr = "";
  child.stderr.on("data", (d) => (stderr += d));
  const exited = new Promise((resolve) => {
    child.on("error", (e) => resolve({ code: -1, error: e }));
    child.on("close", (code) => resolve({ code }));
  });

  let buf = "";
  let finished = false;
  try {
    for await (const chunk of child.stdout) {
      buf += chunk;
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
        if (ev.type === "stream_event" && !ev.parent_tool_use_id) {
          const e = ev.event;
          // The exact model, as the API names it in each reply (not the "opus" alias we asked for).
          if (e?.type === "message_start" && e.message?.model) yield { type: "meta", model: e.message.model };
          if (e?.type === "content_block_delta" && e.delta?.type === "text_delta") yield { type: "text", text: e.delta.text };
        } else if (ev.type === "system" && ev.subtype === "init") {
          seenVersion = ev.claude_code_version || seenVersion;
        } else if (ev.type === "system" && ev.subtype === "hook_response") {
          const m = /^stayember-effort:(\w+)/.exec(ev.stdout || "");
          if (m) yield { type: "meta", effort: m[1] };
        } else if (ev.type === "rate_limit_event" && ev.rate_limit_info?.status === "rejected") {
          // The plan is out. Don't let Claude Code sit and wait for the reset.
          throw limitError(ev.rate_limit_info.resetsAt);
        } else if (ev.type === "system" && ev.subtype === "api_retry" && (ev.usage_limit || ev.error === "rate_limit" || ev.error === "billing_error")) {
          throw limitError(ev.usage_limit?.resets_at);
        } else if (ev.type === "assistant" && ev.error && !ev.parent_tool_use_id) {
          const kind = ERROR_KINDS[ev.error] || "other";
          if (kind === "limit") throw limitError();
          const msg = ev.message?.content?.map?.((c) => c.text || "").join("") || ev.error;
          throw new ProviderError(kind, kind === "auth" ? `Claude Code sign-in problem: ${msg}. Run "claude" in a terminal to sign in again.` : msg, {
            provider: "claude-code",
            code: ev.error,
          });
        } else if (ev.type === "result") {
          if (ev.is_error) {
            throw new ProviderError("other", ev.result || `Claude Code stopped (${ev.subtype})`, { provider: "claude-code" });
          }
          finished = true;
        }
      }
    }
  } finally {
    kill();
  }
  const { code, error } = await exited;
  if (error) {
    throw new ProviderError("auth", "Couldn't start Claude Code. Is it installed?", { provider: "claude-code" });
  }
  if (!finished) {
    throw new ProviderError("transient", `Claude Code stopped before finishing${stderr ? `: ${stderr.trim().slice(0, 300)}` : ` (exit ${code})`}.`, {
      provider: "claude-code",
    });
  }
  yield { type: "finish", reason: "stop" };
}
