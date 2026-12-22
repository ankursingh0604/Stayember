// Attached files. Each one is read once, in a separate process, and only what was read
// (text and small pictures) is kept in Stayember's data folder. The original isn't kept.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fork } from "node:child_process";
import { fileURLToPath } from "node:url";
import { pipeline } from "node:stream/promises";

const WORKER = fileURLToPath(new URL("./worker.js", import.meta.url));
const ID = /^[0-9a-f-]{36}$/;
const MAX_UPLOAD = 4 * 2 ** 30;
const AT_ONCE = 2;
const DAY = 86_400_000;

export class FileStore {
  constructor(dataDir) {
    this.dir = path.join(dataDir, "files");
    this.toolsDir = path.join(dataDir, "tools");
    this.jobs = new Map(); // id -> { meta, child }
    this.waiting = [];
  }

  #folder(id) {
    if (!ID.test(id || "")) throw Object.assign(new Error("File not found"), { status: 404 });
    return path.join(this.dir, id);
  }

  get(id) {
    const folder = this.#folder(id);
    const job = this.jobs.get(id);
    if (job) return job.meta;
    try {
      const meta = JSON.parse(fs.readFileSync(path.join(folder, "meta.json"), "utf8"));
      if (meta.status === "reading") return { ...meta, status: "unreadable", notes: ["Stayember was closed while reading this file. Attach it again."] };
      return meta;
    } catch {
      return null;
    }
  }

  text(id) {
    try {
      return fs.readFileSync(path.join(this.#folder(id), "text.txt"), "utf8");
    } catch {
      return "";
    }
  }

  // Pictures as data addresses, the way chat models take them.
  images(id) {
    const folder = this.#folder(id);
    return (this.get(id)?.images || []).flatMap(({ file, label }) => {
      try {
        return [{ label, url: `data:image/jpeg;base64,${fs.readFileSync(path.join(folder, path.basename(file))).toString("base64")}` }];
      } catch {
        return [];
      }
    });
  }

  // What the chat history and the screen need to know about a file.
  brief(id) {
    const m = this.get(id);
    return m && { id, name: m.name, size: m.size, status: m.status, detail: m.detail || "", notes: m.notes || [], progress: m.progress, chars: m.chars || 0, pictures: m.images?.length || 0 };
  }

  #save(meta) {
    const { progress, ...keep } = meta;
    fs.writeFileSync(path.join(this.#folder(meta.id), "meta.json"), JSON.stringify(keep));
  }

  async add(name, stream) {
    const id = crypto.randomUUID();
    const folder = this.#folder(id);
    fs.mkdirSync(folder, { recursive: true });
    let size = 0;
    try {
      await pipeline(
        stream,
        async function* (source) {
          for await (const chunk of source) {
            size += chunk.length;
            if (size > MAX_UPLOAD) throw Object.assign(new Error("That file is too big. Stayember can take files up to 4 GB."), { status: 413 });
            yield chunk;
          }
        },
        fs.createWriteStream(path.join(folder, "original")),
      );
    } catch (e) {
      fs.rmSync(folder, { recursive: true, force: true });
      throw e;
    }
    const meta = { id, name: String(name || "file").replace(/[\r\n\]]+/g, " ").slice(0, 200), size, at: Date.now(), status: "reading", progress: "Waiting to be read", notes: [], images: [] };
    this.#save(meta);
    this.jobs.set(id, { meta, child: null });
    this.waiting.push(id);
    this.#next();
    return this.brief(id);
  }

  #next() {
    const active = [...this.jobs.values()].filter((j) => j.child).length;
    if (active >= AT_ONCE || !this.waiting.length) return;
    const id = this.waiting.shift();
    const job = this.jobs.get(id);
    if (!job) return this.#next();
    const folder = this.#folder(id);
    job.meta.progress = "Opening the file";
    const child = (job.child = fork(WORKER, [folder], {
      execArgv: ["--max-old-space-size=4096", "--no-warnings"],
      env: { ...process.env, STAYEMBER_TOOLS_DIR: process.env.STAYEMBER_TOOLS_DIR || this.toolsDir },
      stdio: ["ignore", "ignore", "pipe", "ipc"],
      windowsHide: true,
    }));
    let err = "";
    let done = null;
    child.stderr.on("data", (d) => (err = (err + d).slice(-2000)));
    child.on("message", (m) => {
      if (m.done) done = m.done;
      else if (m.progress) job.meta.progress = m.progress;
    });
    let ended = false;
    const end = () => {
      if (ended) return;
      ended = true;
      if (this.jobs.get(id) === job) {
        const failed = { status: "unreadable", kind: "File", notes: [/heap|memory/i.test(err) ? "Stayember ran out of memory reading this file. Try a smaller part of it." : "Reading this file failed. It may be damaged."], images: [], chars: 0 };
        Object.assign(job.meta, done || failed, { progress: undefined });
        fs.rmSync(path.join(folder, "original"), { force: true });
        this.#save(job.meta);
        this.jobs.delete(id);
      }
      this.#next();
    };
    child.on("error", end);
    child.on("close", end);
    this.#next();
  }

  remove(id) {
    const folder = this.#folder(id);
    const job = this.jobs.get(id);
    this.jobs.delete(id);
    const wipe = () => fs.rmSync(folder, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
    if (job?.child) {
      job.child.once("close", wipe);
      job.child.kill();
    } else wipe();
  }

  // Deletes files no chat or task uses (attached but never sent, or their chat was deleted).
  clean(used, olderThan = DAY) {
    let ids = [];
    try {
      ids = fs.readdirSync(this.dir).filter((n) => ID.test(n));
    } catch {}
    for (const id of ids) {
      if (used.has(id) || this.jobs.has(id)) continue;
      if (Date.now() - (this.get(id)?.at || 0) > olderThan) this.remove(id);
    }
  }

  close() {
    for (const { child } of this.jobs.values()) child?.kill();
  }
}
