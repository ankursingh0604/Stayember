// Runs list_files and search_files in a worker thread.
import fs from "node:fs";
import path from "node:path";
import { parentPort, workerData } from "node:worker_threads";
import { isSecret } from "./tools.js";

const SKIP = new Set(["node_modules", ".git", ".hg", ".svn", "__pycache__", ".venv", "venv", ".next", ".cache", ".idea", ".vs"]);
const { kind, root, full, pattern } = workerData;
const MAX = kind === "list_files" ? 400 : 100;

function* walk(dir) {
  let entries = [];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  } catch {}
  const folders = [];
  for (const e of entries) {
    if (e.isDirectory()) SKIP.has(e.name) || folders.push(e.name);
    else if (e.isFile()) yield path.join(dir, e.name);
  }
  for (const f of folders) yield* walk(path.join(dir, f));
}

const name = (f) => path.relative(root, f).split(path.sep).join("/");

try {
  const stat = fs.statSync(full, { throwIfNoEntry: false });
  if (!stat) throw new Error("There is no such file or folder.");
  const files = stat.isDirectory() ? walk(full) : [full];
  const out = [];
  let more = false;
  if (kind === "list_files") {
    // A pattern without a slash matches names in any folder.
    const glob = pattern && (/[\\/]/.test(pattern) ? pattern : `**/${pattern}`);
    for (const f of files) {
      if (glob && !path.matchesGlob(path.relative(stat.isDirectory() ? full : root, f), path.normalize(glob))) continue;
      if (out.length >= MAX) {
        more = true;
        break;
      }
      out.push(name(f));
    }
  } else {
    let re;
    try {
      re = new RegExp(pattern);
    } catch {
      re = new RegExp(String(pattern).replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
    }
    search: for (const f of files) {
      if (isSecret(f)) continue;
      let text;
      try {
        if (fs.statSync(f).size > 1_500_000) continue;
        text = fs.readFileSync(f, "utf8");
      } catch {
        continue;
      }
      if (text.includes("\0")) continue;
      for (const [i, line] of text.split(/\r?\n/).entries()) {
        if (!re.test(line)) continue;
        if (out.length >= MAX) {
          more = true;
          break search;
        }
        out.push(`${name(f)}:${i + 1}: ${line.trim().slice(0, 300)}`);
      }
    }
  }
  if (more) out.push(`[only the first ${MAX} are shown; narrow it down to see the rest]`);
  parentPort.postMessage({ text: out.join("\n") });
} catch (e) {
  parentPort.postMessage({ error: e.message });
}
