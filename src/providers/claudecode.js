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
import { killTree } from "../work/tools.js";
import { claudeUsage } from "../usage.js";

export const supportsTools = false; // Claude Code runs its own tools; it can't serve another app's tool calls
export const ownTools = true; // so in the user's folder it works with those, not with Stayember's

export const MODELS = [
  { id: "", name: "Default model" },
  { id: "opus", name: "Opus" },
  { id: "sonnet", name: "Sonnet" },
  { id: "haiku", name: "Haiku" },
];

// Claude Code's effort levels. A model that lacks the chosen level uses the closest lower one.
export const EFFORTS = ["low", "medium", "high", "xhigh", "max"];

const EFFORT_HOOK = fileURLToPath(new URL("./effort-hook.js", import.meta.url));
const WORK_HOOK = fileURLToPath(new URL("./work-hook.js", import.meta.url));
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

// Claude Code's tools in Stayember's terms, so another model can carry on the work and the
// user is asked about them the same way. Returns null for tools with no match.
export function fromClaudeTool(name, x = {}) {
  switch (name) {
    case "Read": return { name: "read_file", args: { path: x.file_path, ...(x.offset ? { offset: x.offset } : {}), ...(x.limit ? { limit: x.limit } : {}) } };
    case "Write": return { name: "write_file", args: { path: x.file_path, content: x.content } };
    case "Edit": return { name: "edit_file", args: { path: x.file_path, old_text: x.old_string, new_text: x.new_string, ...(x.replace_all ? { replace_all: true } : {}) } };
    case "Bash": case "PowerShell": case "Monitor": return { name: "run_command", args: { command: x.command } };
    case "Glob": return { name: "list_files", args: { ...(x.path ? { path: x.path } : {}), pattern: x.pattern } };
    case "Grep": return { name: "search_files", args: { pattern: x.pattern, ...(x.path ? { path: x.path } : {}) } };
    default: return null;
  }
}

export const plain = (c) => (typeof c === "string" ? c : Array.isArray(c) ? c.map((p) => p.text || "").join("\n") : "");

// Claude Code numbers the lines of a file it reads. The other models' tools don't, and would
// take the numbers for part of the file when they change it.
export function withoutLineNumbers(text) {
  const lines = text.split("\n");
  const numbered = lines.map((l) => /^ *(\d+)(\t|→|$)/.exec(l));
  if (!/\t|→/.test(lines[0]) || !numbered.every((m, i) => m && (i === 0 || Number(m[1]) === Number(numbered[i - 1][1]) + 1))) return text;
  return lines.map((l, i) => l.slice(numbered[i][0].length)).join("\n");
}

// What Claude Code needs to be told: everything so far, or only what it hasn't seen when it
// picks its own session up again.
export function toWorkPrompt(messages, resumed) {
  const turns = messages.filter((m) => m.role !== "system");
  const last = turns.at(-1);
  const own = last?.role === "user" && !last.note;
  const before = own ? turns.slice(0, -1) : turns;
  // Nothing happened since Claude itself stopped, apart from Stayember asking it to go on.
  if (resumed && !own && turns.every((m) => m.note)) return "Carry on with the user's latest request from where the work stands. Files may have changed since. Don't redo finished parts.";
  const lines = before.map((m) => {
    if (m.role === "tool") return `Result: ${m.content}`;
    const calls = (m.tool_calls || []).map((tc) => `Did: ${tc.function.name} ${tc.function.arguments}`);
    return [m.content && `${m.role === "user" ? "User" : "Assistant"}: ${m.content}`, ...calls].filter(Boolean).join("\n");
  });
  if (!lines.length) return own ? last.content : "Carry on.";
  const intro = resumed ? "Since your last message, another assistant carried on this work in the same folder" : "This work was started by another assistant in the same folder";
  return `<work_so_far>\n${intro}. Files may have changed since.\n\n${lines.join("\n")}\n</work_so_far>\n\n${own ? last.content : "Carry on with the user's latest request from where the work stands. Don't redo finished parts."}`;
}

// Working in the user's folder. Claude Code keeps its own tools and settings; a hook sends
// every tool it wants to use to Stayember first, which asks the user.
// A session the user had with Claude Code itself is carried on in a copy, so theirs stays as it is.
function workArgs(work, { resume, fork }, stateDir) {
  const node = (file, extra) => ({ type: "command", command: process.execPath, args: [file], ...extra });
  const file = path.join(stateDir, "stayember-work-settings.json");
  fs.writeFileSync(
    file,
    JSON.stringify({
      disableAllHooks: false,
      hooks: {
        PreToolUse: [{ matcher: "*", hooks: [node(WORK_HOOK, { timeout: 86_400, onFailure: "block" })] }],
        Stop: [{ hooks: [node(EFFORT_HOOK, { timeout: 10 })] }],
      },
    }),
  );
  return ["-p", "--output-format", "stream-json", "--verbose", "--include-partial-messages", "--include-hook-events", "--permission-mode", "default", "--settings", isWin ? `"${file}"` : file, ...(resume ? ["--resume", resume, ...(fork ? ["--fork-session"] : [])] : [])];
}

export async function* stream(account, req, opts = {}) {
  if (!req.work) return yield* once(account, req, opts);
  if (!canReportEffort(seenVersion || account.version)) {
    throw new ProviderError("rejected", 'Claude Code is too old to work in folders. Run "claude update".', { provider: "claude-code" });
  }
  const { id, fork, origin } = req.work.claude || {};
  // Its saved session can be gone, as Claude Code tidies up old ones. Then the session the work
  // was picked up from is used again, and without that it starts again with everything.
  const ways = [
    ...(id ? [{ resume: id, fork, unseen: req.work.unseen }] : []),
    ...(origin && req.work.sinceOrigin ? [{ resume: origin.id, fork: true, unseen: req.work.sinceOrigin }] : []),
    {},
  ];
  for (const [i, way] of ways.entries()) {
    try {
      return yield* once(account, { ...req, ...way }, opts);
    } catch (e) {
      if (i === ways.length - 1 || !/No conversation found/i.test(e.message)) throw e;
    }
  }
}

async function* once(account, { model, messages, work, resume, fork, unseen }, { signal, cwd, spawnImpl } = {}) {
  const workdir = work?.cwd || cwd || account.workdir;
  if (workdir) fs.mkdirSync(workdir, { recursive: true });
  if (work) fs.mkdirSync(account.workdir, { recursive: true });
  const args = work ? workArgs(work, { resume, fork }, account.workdir) : [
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
  const input = work ? { args: [], stdin: toWorkPrompt(resume ? unseen : messages, !!resume) } : toInput(messages);
  args.push(...input.args);
  if (model) args.push("--model", model);
  const effort = EFFORTS.includes(account.effort) ? account.effort : "";
  if (effort) args.push("--effort", effort);
  if (!work && workdir && canReportEffort(seenVersion || account.version)) {
    // A Stop hook that prints the effort level. The file is named relative to the working
    // folder because Windows folder names can contain spaces.
    const hook = { type: "command", command: process.execPath, args: [EFFORT_HOOK], timeout: 10 };
    fs.writeFileSync(path.join(workdir, SETTINGS_FILE), JSON.stringify({ hooks: { Stop: [{ hooks: [hook] }] } }));
    args.push("--include-hook-events", "--settings", SETTINGS_FILE);
  }
  // This variable would override the level picked in Stayember.
  const env = { ...process.env, ...work?.env, ...(work ? { STAYEMBER_WORK_URL: work.hook.url, STAYEMBER_WORK_SECRET: work.hook.secret } : {}) };
  if (work) delete env.CLAUDECODE; // set when Stayember was itself started from Claude Code
  if (effort) delete env.CLAUDE_CODE_EFFORT_LEVEL;

  const child = run(claudeBin(account), args, { cwd: workdir, env, spawnImpl });
  // On Windows Claude Code runs inside a command prompt, so stopping only that would leave
  // Claude Code itself running.
  let over = false;
  const kill = () => {
    if (over) return;
    over = true;
    if (isWin) killTree(child);
    else if (!child.killed) child.kill();
  };
  if (signal?.aborted) kill();
  signal?.addEventListener("abort", kill, { once: true });
  child.stdin.on("error", () => {});
  child.stdin.end(input.stdin);

  let stderr = "";
  child.stderr.on("data", (d) => (stderr += d));
  const exited = new Promise((resolve) => {
    child.on("error", (e) => resolve({ code: -1, error: e }));
    child.on("close", (code) => ((over = true), resolve({ code })));
  });

  // When a reply is cut off halfway, Claude Code writes it again from the start, in other words
  // and not always in pieces. In a chat the reply is carried on from where it stopped, like any
  // other model's. In the user's folder Claude Code goes on, as it knows what it was doing, and
  // the new text is held until it is complete.
  const cutOff = () => new ProviderError("transient", "Claude's reply was cut off.", { provider: "claude-code" });
  const GIVE_UP_AFTER = 4; // tries to reach Claude, about 4 seconds; Claude Code itself goes on for minutes
  let written = ""; // text passed on from the message being written
  let whole = true;
  let cut = false;
  let cutTimer;

  const known = new Map(); // tool calls passed on, so their results are too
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
          if (e?.type === "message_start") {
            if (cut && !work) throw cutOff();
            whole = false;
            if (!cut) written = "";
            if (e.message?.model) yield { type: "meta", model: e.message.model };
          }
          if (e?.type === "content_block_delta" && e.delta?.type === "text_delta" && !cut) {
            written += e.delta.text;
            yield { type: "text", text: e.delta.text };
          }
          if (e?.type === "message_delta" && e.delta?.stop_reason) whole = true;
          if (e?.type === "message_stop" && !whole && written.trim()) {
            cut = true;
            // The reason, such as a used-up plan, comes right after. Don't wait for a new try.
            if (!work) cutTimer = setTimeout(kill, 3000);
          }
        } else if (ev.type === "system" && ev.subtype === "init") {
          seenVersion = ev.claude_code_version || seenVersion;
          if (work && ev.session_id) yield { type: "meta", session: ev.session_id };
        } else if (ev.type === "system" && ev.subtype === "hook_response") {
          const m = /^stayember-effort:(\w+)/.exec(ev.stdout || "");
          if (m) yield { type: "meta", effort: m[1] };
        } else if (ev.type === "rate_limit_event") {
          const usage = claudeUsage(ev.rate_limit_info);
          if (usage) yield { type: "usage", usage };
          // The plan is out. Don't let Claude Code sit and wait for the reset.
          if (ev.rate_limit_info?.status === "rejected") throw limitError(ev.rate_limit_info.resetsAt);
        } else if (ev.type === "system" && ev.subtype === "api_retry" && (ev.usage_limit || ev.error === "rate_limit" || ev.error === "billing_error")) {
          throw limitError(ev.usage_limit?.resets_at);
        } else if (ev.type === "system" && ev.subtype === "api_retry" && ((cut && !work) || ev.attempt >= GIVE_UP_AFTER)) {
          throw written.trim() ? cutOff() : new ProviderError("transient", "Claude isn't answering right now.", { provider: "claude-code", status: 503 });
        } else if (ev.type === "assistant" && ev.error && !ev.parent_tool_use_id) {
          const kind = ERROR_KINDS[ev.error] || "other";
          if (kind === "limit") throw limitError();
          const msg = ev.message?.content?.map?.((c) => c.text || "").join("") || ev.error;
          throw new ProviderError(kind, kind === "auth" ? `Claude Code sign-in problem: ${msg}. Run "claude" in a terminal to sign in again.` : msg, {
            provider: "claude-code",
            code: ev.error,
          });
        } else if (cut && !work && ev.type === "assistant" && !ev.parent_tool_use_id) {
          throw cutOff();
        } else if (work && !ev.parent_tool_use_id && ev.type === "assistant") {
          const blocks = ev.message?.content || [];
          const said = blocks.filter((b) => b.type === "text").map((b) => b.text).join("");
          if (cut && said) {
            yield { type: "text", text: said.startsWith(written) ? said.slice(written.length) : `\n\n${said}` };
            cut = false;
          }
          const calls = blocks.filter((b) => b.type === "tool_use").map((b) => [b.id, fromClaudeTool(b.name, b.input)]).filter(([, t]) => t);
          for (const [id, t] of calls) known.set(id, t.name);
          const m = { role: "assistant", content: said };
          if (calls.length) m.tool_calls = calls.map(([id, t]) => ({ id, type: "function", function: { name: t.name, arguments: JSON.stringify(t.args) } }));
          if (m.content || calls.length) yield { type: "history", message: m };
        } else if (work && !ev.parent_tool_use_id && ev.type === "user" && Array.isArray(ev.message?.content)) {
          for (const b of ev.message.content) {
            if (b.type === "tool_result" && known.has(b.tool_use_id)) yield { type: "history", message: { role: "tool", tool_call_id: b.tool_use_id, content: (known.get(b.tool_use_id) === "read_file" ? withoutLineNumbers(plain(b.content)) : plain(b.content)).slice(0, 16_000) || "(no output)" }, failed: !!b.is_error };
          }
        } else if (ev.type === "result") {
          if (ev.is_error) {
            throw new ProviderError("other", ev.result || ev.errors?.join(" ") || `Claude Code stopped (${ev.subtype})`, { provider: "claude-code" });
          }
          finished = true;
        }
      }
    }
  } finally {
    clearTimeout(cutTimer);
    signal?.removeEventListener("abort", kill);
    kill();
  }
  if (cut && !work) throw cutOff();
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
