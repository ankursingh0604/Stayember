// Reads a Claude Code session that stopped, usually because the plan ran out, so the work can
// carry on here. Claude Code keeps each session as one JSON line per event in its own folder.
// These files are only ever read. When Claude carries on, it works in a copy it makes itself
// (--fork-session), so the user's own session stays exactly as it was.
//
// The format isn't documented and changes often. Anything not recognised is skipped, and a
// session that can't be understood is reported as such instead of being guessed at.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { fromClaudeTool, plain, withoutLineNumbers } from "../providers/claudecode.js";
import { isSecret } from "./tools.js";

const isWin = process.platform === "win32";
const MAX_RESULT = 16_000; // characters of one result, as in the rest of the work mode
const SESSION = /^[0-9a-f]{8}-[0-9a-f-]{27}$/;

export const claudeDir = (env = {}) => env.CLAUDE_CONFIG_DIR || path.join((isWin ? env.USERPROFILE : env.HOME) || os.homedir(), ".claude");

const real = (p) => {
  try {
    return fs.realpathSync.native(p);
  } catch {
    return path.resolve(p);
  }
};
const same = (a, b) => (isWin ? a.toLowerCase() === b.toLowerCase() : a === b);

// ------------------------------------------------------------ finding sessions
// Claude Code names the folder after the project's path with every other character as "-",
// and cuts long names and adds a code. Different paths can get one name, so the path inside
// the session decides.
const folderName = (p) => p.replace(/[^a-zA-Z0-9]/g, "-");
const LONG = 200;

function matches(dir, p) {
  const name = folderName(p);
  return name.length > LONG ? dir.toLowerCase().startsWith(name.slice(0, LONG).toLowerCase()) : dir.toLowerCase() === name.toLowerCase();
}

function sessionFiles(dir) {
  let names = [];
  try {
    names = fs.readdirSync(dir);
  } catch {}
  return names
    .filter((n) => n.endsWith(".jsonl") && SESSION.test(n.slice(0, -6)))
    .flatMap((n) => {
      try {
        const { mtimeMs, size } = fs.statSync(path.join(dir, n));
        return size ? [{ id: n.slice(0, -6), file: path.join(dir, n), at: mtimeMs, size }] : [];
      } catch {
        return [];
      }
    });
}

function projectDirs(env) {
  const base = path.join(claudeDir(env), "projects");
  try {
    return fs.readdirSync(base, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => ({ name: d.name, dir: path.join(base, d.name) }));
  } catch {
    return [];
  }
}

// The folder a session was started in, from the start of its file.
function startedIn(file) {
  const fd = fs.openSync(file, "r");
  try {
    const buf = Buffer.alloc(512 * 1024);
    const text = buf.toString("utf8", 0, fs.readSync(fd, buf, 0, buf.length, 0));
    const m = /"cwd":("(?:[^"\\]|\\.)*")/.exec(text);
    return m ? JSON.parse(m[1]) : null;
  } catch {
    return null;
  } finally {
    fs.closeSync(fd);
  }
}

// A name that may come from a short Windows path, such as C:\Users\MYNAME~1\shop.
const SHORT = /(^|-)[a-z0-9]{1,6}-\d(-|$)/i;

// Sessions started in this folder, newest first. `cwd` is the folder as the user named it,
// which can differ from the real one (a link, or /tmp on a Mac). Claude Code may have been
// started by yet another name for it, so when needed the path inside the others is looked at.
export function findSessions(root, { env = {}, cwd = root } = {}) {
  const dirs = projectDirs(env);
  const named = dirs.filter((d) => matches(d.name, root) || matches(d.name, cwd));
  const here = (list, unsure) =>
    list
      .flatMap((d) => sessionFiles(d.dir))
      .filter((s) => {
        const at = startedIn(s.file);
        return at === null ? unsure : same(real(at), root);
      });
  const found = here(named, true);
  // One look per folder is enough, as there can be a thousand sessions.
  const others = dirs.filter((d) => {
    if (named.includes(d) || (found.length && !(isWin && SHORT.test(d.name)))) return false;
    const [newest] = sessionFiles(d.dir).sort((a, b) => b.at - a.at);
    const at = newest && startedIn(newest.file);
    return !!at && same(real(at), root);
  });
  return [...found, ...here(others, false)].sort((a, b) => b.at - a.at);
}

// Other folders with recent sessions, for someone who is in the wrong one.
export function foldersWithSessions(root, { env = {}, max = 5 } = {}) {
  const newest = projectDirs(env)
    .flatMap((d) => sessionFiles(d.dir).sort((a, b) => b.at - a.at).slice(0, 1))
    .sort((a, b) => b.at - a.at);
  const out = [];
  for (const s of newest.slice(0, 40)) {
    const at = startedIn(s.file);
    if (!at || same(real(at), root) || out.some((o) => same(o.path, at)) || !fs.existsSync(at)) continue;
    out.push({ path: at, at: s.at });
    if (out.length >= max) break;
  }
  return out;
}

// Whether the session is still open in a Claude Code window. Claude Code keeps a small note
// for each running window; its process may have ended without tidying up.
export function isOpen(id, env = {}) {
  const dir = path.join(claudeDir(env), "sessions");
  let names = [];
  try {
    names = fs.readdirSync(dir).filter((n) => /^\d+\.json$/.test(n));
  } catch {}
  return names.some((n) => {
    try {
      const s = JSON.parse(fs.readFileSync(path.join(dir, n), "utf8"));
      if (s.sessionId !== id) return false;
      process.kill(s.pid, 0);
      return true;
    } catch (e) {
      return e.code === "EPERM"; // running, as another user
    }
  });
}

// ------------------------------------------------------------ reading one session
// Split by hand: readline also breaks lines at two rare characters that JSON leaves as they are.
async function* lines(file) {
  const decoder = new StringDecoder("utf8");
  let buf = "";
  for await (const chunk of fs.createReadStream(file, { highWaterMark: 1 << 20 })) {
    const parts = (buf + decoder.write(chunk)).split("\n");
    buf = parts.pop();
    yield* parts;
  }
  yield buf;
}

// Keys and passwords that were printed or pasted along the way.
const KEYS = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(-----END [A-Z ]*PRIVATE KEY-----|$)/g,
  /\b(sk-[A-Za-z0-9_-]{20,}|gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,}|gsk_[A-Za-z0-9]{30,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{30,}|xox[abprs]-[A-Za-z0-9-]{10,}|eyJ[A-Za-z0-9_-]{15,}\.[A-Za-z0-9_-]{15,}\.[A-Za-z0-9_-]{10,})/g,
];
const HIDDEN = "[a key was left out here]";

const inTag = (text, tag) => new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`).exec(text)?.[1].trim() || "";
const textOf = (c) => (typeof c === "string" ? c : (c || []).filter((b) => b.type === "text").map((b) => b.text).join("\n"));
const pictures = (c) => (Array.isArray(c) ? c.filter((b) => b.type === "image" || b.type === "document").length : 0);
const cut = (t, max) => (t.length > max ? `${t.slice(0, max * 0.7)}\n[... ${t.length - max} characters left out ...]\n${t.slice(-max * 0.3)}` : t);
// Reminders Claude Code adds for Claude; no part of what the user or a tool said.
const withoutReminders = (t) => t.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, "");

// What Stayember itself told Claude, in a session that the user went on with in Claude Code.
const OURS = /^(Carry on with the user's latest request from where|Check the work done while you were out of usage)/;

// Tools that only manage Claude Code itself.
const INTERNAL = new Set(["ToolSearch", "TaskOutput", "BashOutput", "TaskGet", "TaskList", "ListAgents", "EnterPlanMode", "KillShell", "TaskStop"]);

/* The session as work another model can carry on:
   { id, mark, cwd, messages, asked, said, stopped, changed, left }
   asked    what the user last asked for
   stopped  { kind: "limit" | "error" | "cut" | null, text, resetsAt }; null when Claude had finished
   changed  files Claude changed
   left     { pictures, keys }: how many were not taken over */
export async function readSession(file) {
  const rows = new Map(); // the parts of the conversation, by id
  const byMessage = new Map(); // Claude's message id -> its rows, as each piece has its own
  const results = new Map(); // tool call id -> its result
  let last = null;
  let progress = ""; // the last thing Claude itself did
  let cwd = null;
  let known = 0;
  for await (const line of lines(file)) {
    if (!line.includes('"uuid"')) continue; // requests, settings and other notes
    let r;
    try {
      r = JSON.parse(line);
    } catch {
      continue; // the last line, while Claude Code is writing it
    }
    if (typeof r?.uuid !== "string" || r.isSidechain) continue; // a helper's own conversation
    cwd ||= r.cwd || null;
    const again = rows.has(r.uuid);
    const content = r.message?.content;
    const row = { uuid: r.uuid, parent: r.parentUuid, type: r.type };
    rows.set(r.uuid, row);
    if (r.type === "attachment") {
      if (r.attachment?.type === "queued_command") row.queued = r.attachment.prompt;
      continue;
    }
    if (r.type !== "user" && r.type !== "assistant") continue;
    if (typeof content !== "string" && !Array.isArray(content)) continue;
    known++;
    Object.assign(row, { content, meta: !!r.isMeta, summary: !!r.isCompactSummary, message: r.message.id });
    if (r.isApiErrorMessage) {
      row.error = { type: r.error || "", text: textOf(content), resetsAt: (r.quotaLimits?.resetsAt || r.apiErrorParams?.rate_limit_info?.resetsAt || 0) * 1000 || null };
    } else if (r.type === "assistant" && row.message && !again) {
      byMessage.set(row.message, [...(byMessage.get(row.message) || []), row]);
    }
    if (r.type === "assistant" && !row.error) progress = r.uuid;
    if (r.type === "user" && Array.isArray(content)) {
      for (const b of content) if (b.type === "tool_result") results.set(b.tool_use_id, b);
    }
    last = row;
  }
  if (!last || !known) throw new Error("This Claude Code session holds no conversation that Stayember can read.");

  // Going back in Claude Code starts a new branch, so the latest message leads to what counts.
  const chain = [];
  const been = new Set();
  for (let at = last; at && !been.has(at.uuid); at = rows.get(at.parent)) (been.add(at.uuid), chain.unshift(at));

  const messages = [];
  const left = { pictures: 0, keys: 0 };
  const changed = new Set();
  const clean = (t) => {
    let s = t;
    for (const k of KEYS) s = s.replace(k, () => (left.keys++, HIDDEN));
    return s;
  };
  const user = (content, note = false) => content.trim() && messages.push({ role: "user", content: clean(content), ...(note ? { note: true } : {}) });
  const seenPictures = (n) => (n ? ((left.pictures += n), `\n[${n === 1 ? "A picture was" : `${n} pictures were`} here and can't be shown]`) : "");
  const resultText = (b) => withoutReminders(plain(b.content)) + seenPictures(pictures(b.content));

  const done = new Set(); // Claude's messages already added
  let stopped = null;
  let command = null; // a slash command waiting for the text it stands for
  let todos = "";
  for (const row of chain) {
    if (row.queued !== undefined) {
      const text = textOf(row.queued);
      if (!/^\s*<task-notification>/.test(text)) user(text);
      continue;
    }
    if (!row.content) continue;
    if (row.error) {
      stopped = { kind: row.error.type === "rate_limit" || row.error.type === "billing_error" ? "limit" : "error", text: row.error.text, resetsAt: row.error.resetsAt };
      continue;
    }
    if (row.type === "user") {
      if (Array.isArray(row.content) && row.content.some((b) => b.type === "tool_result")) {
        stopped = null;
        continue;
      }
      const raw = textOf(row.content);
      const text = withoutReminders(raw).trim();
      if (row.summary) user(`[Summary by Claude Code of the work before this point]\n${text.replace(/^If you need specific details from before compaction.*$/gm, "").replace(/\n{3,}/g, "\n\n")}`, true);
      else if (/<command-name>/.test(raw)) command = { uuid: row.uuid, text: `${inTag(raw, "command-name")} ${inTag(raw, "command-args")}`.trim() };
      else if (row.meta) {
        // The user's own commands and skills arrive as the command and then its full text.
        if (command?.uuid === row.parent && text) user(`${command.text}\n\n${text}`);
      } else if (/^<bash-(input|stdout)>/.test(text)) {
        const ran = inTag(text, "bash-input");
        user(ran ? `[The user ran this command: ${ran}]` : `[Its output]\n${cut(`${inTag(text, "bash-stdout")}\n${inTag(text, "bash-stderr")}`.trim() || "(none)", MAX_RESULT)}`, true);
      } else if (/^<task-notification>/.test(text)) {
        user(`[A helper that Claude had started reports: ${inTag(text, "summary")}]\n${cut(inTag(text, "result"), MAX_RESULT)}`, true);
      } else if (/^\[Request interrupted by user/.test(text)) user("[The user stopped Claude here]", true);
      else if (/^<work_so_far>/.test(text)) {
        const end = text.lastIndexOf("</work_so_far>");
        const ask = end < 0 ? "" : text.slice(end + 14).trim();
        user(text.slice(13, end < 0 ? undefined : end).trim(), true);
        user(ask, OURS.test(ask));
      } else if (!/^<local-command-/.test(text)) user(text + seenPictures(pictures(row.content)), OURS.test(text));
      continue;
    }

    stopped = null;
    const pieces = row.message ? byMessage.get(row.message) || [row] : [row];
    if (done.has(pieces[0].uuid)) continue;
    done.add(pieces[0].uuid);
    const blocks = pieces.flatMap((p) => (typeof p.content === "string" ? [{ type: "text", text: p.content }] : p.content));
    const m = { role: "assistant", content: clean(blocks.filter((b) => b.type === "text").map((b) => b.text).join("")), from: "claude" };
    const calls = [];
    const answers = [];
    const others = [];
    for (const b of blocks) {
      if (b.type !== "tool_use") continue;
      const result = results.get(b.id);
      const match = fromClaudeTool(b.name, b.input);
      if (match) {
        const { name, args } = match;
        const secret = name !== "run_command" && args.path && isSecret(args.path);
        if ((name === "edit_file" || name === "write_file") && result && !result.is_error) changed.add(args.path);
        const safe = secret && name !== "read_file" ? { path: args.path, note: "left out, this file may hold keys" } : args;
        calls.push({ id: b.id, type: "function", function: { name, arguments: clean(JSON.stringify(safe)) } });
        let text = "This was cut off before it finished. Check the current state before repeating it.";
        if (result && secret) (left.keys++, (text = "[left out, this file may hold keys]"));
        // Claude Code adds advice for Claude here, such as not to read the file again.
        else if (result && !result.is_error && name === "edit_file") text = "Changed.";
        else if (result && !result.is_error && name === "write_file") text = "Written.";
        else if (result) text = clean(cut((name === "read_file" ? withoutLineNumbers(resultText(result)) : resultText(result)).trimEnd(), MAX_RESULT)) || "(no output)";
        answers.push({ role: "tool", tool_call_id: b.id, content: text });
      } else if (b.name === "TodoWrite") todos = JSON.stringify(b.input?.todos || []);
      else if (!INTERNAL.has(b.name)) {
        const input = b.name === "ExitPlanMode" ? b.input?.plan || "" : JSON.stringify(b.input ?? {});
        const answer = b.name === "Agent" && /^Async agent launched/.test(plain(result?.content)) ? "started, it reports later" : result ? cut(resultText(result), 6000) : "no answer yet";
        others.push(`${b.name}: ${cut(input, 8000)}\nAnswer: ${answer}`);
      }
    }
    if (calls.length) m.tool_calls = calls;
    if (m.content.trim() || calls.length) messages.push(m, ...answers);
    if (others.length) user(`[Claude also used tools you don't have]\n${others.join("\n\n")}`, true);
  }
  if (todos) user(`[Claude's list of steps for this work] ${todos}`, true);
  if (!messages.some((m) => m.role === "user")) throw new Error("This Claude Code session holds no request that Stayember can read.");

  // Without an error it is finished only if Claude had the last word and no step was open.
  const end = messages.findLast((m) => !(m.role === "user" && /^\[Claude/.test(m.content)));
  if (!stopped && (end.role !== "assistant" || end.tool_calls)) stopped = { kind: "cut", text: "", resetsAt: null };
  const asks = messages.filter((m) => m.role === "user" && !m.note);
  // People often type "continue" a few times first; what they want done is before that.
  const asked = asks.findLast((m) => !/^(please\s+)?(continue|carry on|go on|go ahead|keep going|resume|proceed|yes|ok(ay)?|try again|retry)(\s+please)?\W*$/i.test(m.content.trim())) || asks.at(-1);
  for (const m of asks.slice(asks.indexOf(asked) + 1)) m.note = true;
  return {
    id: path.basename(file, ".jsonl"),
    // Tells whether anything happened in it since: asking Claude to continue in vain doesn't count.
    mark: `${progress} ${asked?.content || ""}`.slice(0, 500),
    cwd,
    messages,
    asked: asked?.content || "",
    said: messages.findLast((m) => m.role === "assistant" && m.content.trim())?.content || "",
    stopped: stopped || { kind: null, text: "", resetsAt: null },
    changed: [...changed],
    left,
  };
}
