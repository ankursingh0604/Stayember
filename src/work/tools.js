// What a model can do in the user's folder: look around, read, search, change files and
// run commands. Used for every model except Claude plans, where the user's own Claude Code
// brings its own tools. Nothing here asks the user; src/work/runner.js decides that first.
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { Worker } from "node:worker_threads";

const isWin = process.platform === "win32";
const MAX_OUTPUT = 16_000; // characters of a file or command output given to the model
const MAX_EDIT = 5_000_000;

const tool = (name, description, properties, required) => ({ type: "function", function: { name, description, parameters: { type: "object", properties, required } } });
const str = (description) => ({ type: "string", description });
const int = (description) => ({ type: "integer", description });

export const TOOLS = [
  tool("list_files", "List files in the working folder. Skips folders such as node_modules and .git.", { path: str("Folder to list, default the working folder"), pattern: str('Only names matching this glob, e.g. "**/*.js"') }, []),
  tool("search_files", "Search file contents with a regular expression. Returns file:line: text.", { pattern: str("JavaScript regular expression"), path: str("Folder or file to search, default the working folder") }, ["pattern"]),
  tool("read_file", "Read a file. Also reads PDF, Word, Excel and PowerPoint files as text.", { path: str("File path"), offset: int("First line to read, from 1"), limit: int("Number of lines") }, ["path"]),
  tool("edit_file", "Replace text in a file. old_text must match the file exactly and appear once, so include enough lines around it. Read the file first.", { path: str("File path"), old_text: str("Exact text to replace"), new_text: str("Text to put there"), replace_all: { type: "boolean", description: "Replace every match" } }, ["path", "old_text", "new_text"]),
  tool("write_file", "Create a file, or replace all of an existing one. Use edit_file for small changes.", { path: str("File path"), content: str("The complete content") }, ["path", "content"]),
  tool("run_command", "Run a shell command in the working folder and return its output. No input can be typed into it.", { command: str("The command"), timeout_seconds: int("Stop it after this long, default 120, at most 600") }, ["command"]),
];

const within = (root, p) => {
  const rel = path.relative(root, p);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
};

// Follows links, so a link inside the folder can't lead a change outside it. For a file
// that doesn't exist yet, the nearest existing folder counts.
function realPath(p) {
  let at = p;
  const rest = [];
  for (;;) {
    try {
      return path.join(fs.realpathSync.native(at), ...rest);
    } catch (e) {
      const up = path.dirname(at);
      // A link to something missing: treat what it points to as unknown.
      if (up === at || fs.lstatSync(at, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error(`Can't follow the path ${p}`);
      rest.unshift(path.basename(at));
      at = up;
    }
  }
}

// Where a path given by a model points, and whether that is inside the working folder.
export function locate(root, p) {
  const full = path.resolve(root, String(p || "."));
  // On Windows, just looking at a network path can send sign-in details to it.
  if (isWin && /^[\\/]{2}/.test(full) && !within(root, full)) return { full, inside: false, shown: full };
  // Otherwise the real place counts, because one folder can have several names: /tmp and
  // /private/tmp on a Mac, or other capital letters.
  let real;
  try {
    real = realPath(full);
  } catch {
    return { full, inside: false, shown: full };
  }
  const inside = within(root, real);
  return { full: real, inside, shown: (inside ? path.relative(root, real) : real) || "." };
}

// Files that usually hold passwords and keys. Reading them always needs a yes.
export function isSecret(file) {
  const n = path.basename(file).toLowerCase();
  if (/^\.env/.test(n)) return !/\.(example|sample|template)$/.test(n);
  return /^(id_(rsa|dsa|ecdsa|ed25519)|\.npmrc|\.pypirc|\.netrc|\.git-credentials|credentials(\.json)?)$/.test(n) || /\.(pem|key|p12|pfx|kdbx|ppk)$/.test(n);
}

function readText(file) {
  const stat = fs.statSync(file);
  if (stat.isDirectory()) throw new Error("That is a folder. Use list_files.");
  if (stat.size > MAX_EDIT) throw new Error("That file is too big to open here.");
  try {
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(fs.readFileSync(file));
    if (!text.includes("\0")) return text;
  } catch {}
  return null; // not plain text
}

// The new content an edit or write would produce. Throws a message the model can act on.
export function plan(root, name, args) {
  const { full, shown } = locate(root, args.path);
  if (typeof args.path !== "string" || !args.path.trim()) throw new Error("path is missing.");
  const exists = fs.existsSync(full);
  if (exists && fs.statSync(full).isDirectory()) throw new Error(`${shown} is a folder.`);
  const before = exists ? readText(full) : "";
  if (before === null) throw new Error(`${shown} isn't plain UTF-8 text, so it can't be changed this way.`);
  const crlf = before.includes("\r\n");
  const eol = (t) => (crlf ? t.replace(/\r?\n/g, "\r\n") : t);
  if (name === "write_file") {
    if (typeof args.content !== "string") throw new Error("content is missing.");
    return { full, shown, before, after: eol(args.content), exists };
  }
  if (!exists) throw new Error(`There is no file ${shown}.`);
  if (typeof args.old_text !== "string" || !args.old_text || typeof args.new_text !== "string") throw new Error("old_text and new_text are both needed.");
  const old = eol(args.old_text);
  const parts = before.split(old);
  if (parts.length === 1) throw new Error(`old_text wasn't found in ${shown}. Read the file and copy the text exactly.`);
  if (parts.length > 2 && !args.replace_all) throw new Error(`old_text appears ${parts.length - 1} times in ${shown}. Include more lines around it, or set replace_all.`);
  return { full, shown, before, after: parts.join(eol(args.new_text)), exists };
}

// Changed lines with a little around them, as [sign, text] pairs. ["~", ""] marks a gap.
export function diff(before, after, around = 2) {
  const lines = (t) => (t === "" ? [] : t.replace(/\r\n/g, "\n").replace(/\n$/, "").split("\n"));
  const a = lines(before);
  const b = lines(after);
  let top = 0;
  while (top < a.length && top < b.length && a[top] === b[top]) top++;
  let end = 0;
  while (end < a.length - top && end < b.length - top && a[a.length - 1 - end] === b[b.length - 1 - end]) end++;
  const x = a.slice(top, a.length - end);
  const y = b.slice(top, b.length - end);
  const all = a.slice(0, top).map((l) => [" ", l]);
  if (x.length * y.length > 2_000_000) all.push(...x.map((l) => ["-", l]), ...y.map((l) => ["+", l]));
  else {
    const w = y.length + 1;
    const t = new Uint32Array((x.length + 1) * w);
    for (let i = x.length - 1; i >= 0; i--) for (let j = y.length - 1; j >= 0; j--) t[i * w + j] = x[i] === y[j] ? t[(i + 1) * w + j + 1] + 1 : Math.max(t[(i + 1) * w + j], t[i * w + j + 1]);
    let i = 0;
    let j = 0;
    while (i < x.length || j < y.length) {
      if (i < x.length && j < y.length && x[i] === y[j]) all.push([" ", x[i++]]), j++;
      else if (i < x.length && (j >= y.length || t[(i + 1) * w + j] >= t[i * w + j + 1])) all.push(["-", x[i++]]);
      else all.push(["+", y[j++]]);
    }
  }
  all.push(...a.slice(a.length - end).map((l) => [" ", l]));
  const near = new Uint8Array(all.length);
  all.forEach(([s], i) => {
    if (s !== " ") near.fill(1, Math.max(0, i - around), i + around + 1);
  });
  const out = [];
  all.forEach((l, i) => {
    if (near[i]) out.push(l);
    else if (out.length && out.at(-1)[0] !== "~") out.push(["~", ""]);
  });
  if (out.at(-1)?.[0] === "~") out.pop();
  if (!out.length && before !== after) out.push(["~", "only line endings or the last empty line change"]);
  return out;
}

function shorten(text, max = MAX_OUTPUT) {
  if (text.length <= max) return text;
  const head = Math.floor(max * 0.3);
  return `${text.slice(0, head)}\n[... ${text.length - max} characters left out ...]\n${text.slice(text.length - (max - head))}`;
}

// Looking through many files happens beside the server, so a slow pattern can't freeze it.
function look(data, signal) {
  return new Promise((resolve, reject) => {
    const w = new Worker(new URL("./look.js", import.meta.url), { workerData: data });
    const stop = (msg) => (w.terminate(), reject(new Error(msg)));
    const timer = setTimeout(() => stop("That took too long. Try a simpler pattern or a smaller folder."), 30_000);
    const onAbort = () => stop("Stopped.");
    signal?.addEventListener("abort", onAbort, { once: true });
    const end = (fn) => (v) => (clearTimeout(timer), signal?.removeEventListener("abort", onAbort), fn(v));
    w.on("message", end((m) => (m.error ? reject(new Error(m.error)) : resolve(m.text))));
    w.on("error", end(reject));
  });
}

// Stops a program and everything it started.
export function killTree(child) {
  if (!child.pid) return child.kill?.();
  if (child.exitCode !== null || child.signalCode) return;
  if (isWin) return void spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true }).on("error", () => child.kill());
  try {
    process.kill(-child.pid, "SIGKILL");
  } catch {
    child.kill("SIGKILL");
  }
}

function shell(command) {
  if (!isWin) return ["/bin/sh", ["-c", command]];
  // Encoded, so quotes in the command reach PowerShell unchanged.
  const script = `$ProgressPreference='SilentlyContinue'; [Console]::OutputEncoding=[Text.Encoding]::UTF8; $global:LASTEXITCODE=0\n${command}\n$ok=$?; if ($LASTEXITCODE) { exit $LASTEXITCODE }; if (-not $ok) { exit 1 }`;
  return ["powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-OutputFormat", "Text", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")]];
}

export function runCommand(command, { cwd, env, signal, seconds = 120 }) {
  return new Promise((resolve) => {
    const [bin, args] = shell(command);
    // Python on Windows otherwise writes letters such as é in an old encoding.
    if (isWin) env = { PYTHONIOENCODING: "utf-8", ...env };
    const child = spawn(bin, args, { cwd, env, detached: !isWin, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    let text = "";
    let cut = 0;
    let why = "";
    const add = (d) => {
      text += d;
      if (text.length > 400_000) (cut += text.length - 200_000), (text = text.slice(-200_000));
    };
    for (const s of [child.stdout, child.stderr]) s.setEncoding("utf8").on("data", add);
    let settled = false;
    const end = (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      const clean = text.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "").replace(/\r\n/g, "\n").trimEnd();
      resolve({ code, output: (cut ? `[... ${cut} characters left out ...]\n` : "") + clean, why });
    };
    const stop = (reason) => {
      why = reason;
      killTree(child);
      setTimeout(() => end(null), 3000).unref();
    };
    const onAbort = () => stop("stopped by the user");
    const timer = setTimeout(() => stop(`stopped after ${seconds} seconds`), seconds * 1000);
    if (signal?.aborted) onAbort();
    else signal?.addEventListener("abort", onAbort, { once: true });
    child.on("error", (e) => (add(e.message), end(-1)));
    child.on("close", end);
    // Something it left running in the background may hold the output open.
    child.on("exit", (code) => setTimeout(() => end(code), 1000).unref());
  });
}

async function readAny(files, full, shown, signal) {
  // Word, PDF, Excel and so on, with the same readers as attached files.
  if (!files) throw new Error(`${shown} isn't plain text.`);
  const { id } = await files.add(path.basename(full), fs.createReadStream(full));
  try {
    let f;
    while ((f = files.brief(id))?.status === "reading") {
      if (signal?.aborted) throw new Error("Stopped.");
      await new Promise((r) => setTimeout(r, 150));
    }
    const text = files.text(id);
    if (!text.trim()) throw new Error(`Nothing could be read from ${shown}. ${(f?.notes || []).join(" ")}`);
    return text;
  } finally {
    files.remove(id);
  }
}

// Runs one tool. Returns { text } for the model and { summary, output } for the screen.
export async function execute(name, args, { root, env, signal, files }) {
  if (name === "list_files" || name === "search_files") {
    const { full, shown } = locate(root, args.path);
    const text = await look({ kind: name, root, full, pattern: args.pattern }, signal);
    const n = text ? text.split("\n").length : 0;
    return { text: text || "Nothing found.", summary: `${n} ${name === "list_files" ? "file" : "match"}${n === 1 ? "" : name === "list_files" ? "s" : "es"}`, shown };
  }
  if (name === "read_file") {
    const { full, shown } = locate(root, args.path);
    if (!fs.existsSync(full)) throw new Error(`There is no file ${shown}.`);
    const all = (readText(full) ?? (await readAny(files, full, shown, signal))).replace(/\r\n/g, "\n").split("\n");
    const from = Math.max(1, Math.floor(args.offset) || 1);
    const limit = Math.max(1, Math.floor(args.limit) || 500);
    let part = all.slice(from - 1, from - 1 + limit);
    while (part.length > 1 && part.join("\n").length > MAX_OUTPUT) part = part.slice(0, Math.floor(part.length * 0.8));
    const to = from - 1 + part.length;
    const whole = from === 1 && to >= all.length;
    return { text: `${whole ? "" : `[lines ${from} to ${to} of ${all.length}]\n`}${shorten(part.join("\n"))}` || "(empty file)", summary: whole ? `${all.length} lines` : `lines ${from} to ${to} of ${all.length}` };
  }
  if (name === "write_file" || name === "edit_file") {
    const p = plan(root, name, args);
    fs.mkdirSync(path.dirname(p.full), { recursive: true });
    fs.writeFileSync(p.full, p.after);
    return { text: `${p.exists ? "Changed" : "Created"} ${p.shown}.`, summary: p.exists ? "changed" : "created" };
  }
  if (name === "run_command") {
    if (typeof args.command !== "string" || !args.command.trim()) throw new Error("command is missing.");
    const seconds = Math.min(600, Math.max(1, Number(args.timeout_seconds) || 120));
    const r = await runCommand(args.command, { cwd: root, env, signal, seconds });
    const state = r.why || (r.code === 0 ? "finished" : `failed with exit code ${r.code}`);
    return { text: `[${state}]\n${shorten(r.output) || "(no output)"}`, summary: state, output: r.output, failed: !!r.why || r.code !== 0 };
  }
  throw new Error(`There is no tool called ${name}. Use one of: ${TOOLS.map((t) => t.function.name).join(", ")}.`);
}
