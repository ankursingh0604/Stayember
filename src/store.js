// Local JSON store: settings, connected accounts, fallback window, conversations.
// Everything stays on this computer. The file is written atomically.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";

export function defaultDataDir() {
  const set = process.env.STAYEMBER_DATA_DIR;
  if (set) return set;
  const windows = process.platform === "win32" && process.env.LOCALAPPDATA;
  const base = windows ? process.env.LOCALAPPDATA : os.homedir();
  // Early versions were called Everlit and Relay. A computer that already has one of
  // those data folders keeps using it, so accounts, chats and downloads carry over.
  const names = windows ? ["Stayember", "Everlit", "RelayChat"] : [".stayember", ".everlit", ".relay-chat"];
  for (const name of names) {
    const dir = path.join(base, name);
    if (["data.json", "data.json.bak"].some((f) => fs.existsSync(path.join(dir, f)))) return dir;
  }
  return path.join(base, names[0]);
}

// Shortens by whole characters, so an emoji at the end isn't cut in half.
const cut = (text, max) => [...text.slice(0, max * 4)].slice(0, max).join("");

function emptyState() {
  return {
    // A stable, opaque id for this computer, required by Sign in with ChatGPT.
    hostId: `urn:uuid:${crypto.randomUUID()}`,
    // Key other apps on this computer use to call Stayember's /v1 endpoint.
    proxyKey: `stayember-${crypto.randomBytes(18).toString("base64url")}`,
    accounts: {}, // provider -> credentials
    primary: null, // { provider, model, name }
    backups: [], // [{ provider, model, name }], used in order when the main account is out
    cooldowns: {}, // "provider" or "provider:model" -> time it may be tried again
    activity: [], // switch log, newest first
    settings: { backupCount: 2, retryMainMinutes: 30, backupCooldownMinutes: 60 },
    conversations: [],
    tasks: [],
  };
}

export class Store {
  constructor(dir = defaultDataDir()) {
    this.dir = dir;
    this.file = path.join(dir, "data.json");
    fs.mkdirSync(dir, { recursive: true });
    this.state = this.#load();
  }

  #load() {
    // If data.json is missing but a backup exists, start from the backup.
    const backup = `${this.file}.bak`;
    if (!fs.existsSync(this.file) && fs.existsSync(backup)) fs.copyFileSync(backup, this.file);
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, "utf8"));
      // Keep a copy of the last good file from each start, so a lost or damaged
      // data.json doesn't lose accounts and chats.
      fs.copyFileSync(this.file, backup);
      const base = emptyState();
      const state = { ...base, ...raw, settings: { ...base.settings, ...(raw.settings || {}) } };
      delete state.accounts.pollinations; // the v0.5 free online model was removed
      return state;
    } catch (err) {
      if (err.code !== "ENOENT") {
        // Keep the unreadable file for inspection instead of overwriting it.
        fs.renameSync(this.file, `${this.file}.broken-${Date.now()}`);
      }
      const state = emptyState();
      this.state = state;
      this.save();
      return state;
    }
  }

  save() {
    const tmp = `${this.file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.state), { mode: 0o600 });
    fs.renameSync(tmp, this.file);
  }

  update(fn) {
    fn(this.state);
    this.save();
    return this.state;
  }

  // Conversations -----------------------------------------------------------
  listConversations() {
    return this.state.conversations
      .map(({ id, title, updatedAt, source }) => ({ id, title, updatedAt, ...(source ? { source } : {}) }))
      .sort((a, b) => b.updatedAt - a.updatedAt);
  }

  getConversation(id) {
    return this.state.conversations.find((c) => c.id === id) || null;
  }

  createConversation(title = "New chat") {
    const convo = { id: crypto.randomUUID(), title, messages: [], updatedAt: Date.now() };
    this.update((s) => s.conversations.push(convo));
    return convo;
  }

  addMessage(conversationId, message) {
    let added;
    this.update((s) => {
      const convo = s.conversations.find((c) => c.id === conversationId);
      if (!convo) throw new Error("Conversation not found");
      added = { id: crypto.randomUUID(), at: Date.now(), ...message };
      convo.messages.push(added);
      if (convo.messages.length === 1 && message.role === "user") {
        convo.title = cut(message.content, 60) || "New chat";
        convo.autoTitle = true; // until it gets a proper name (see names.js) or the user gives one
      }
      convo.updatedAt = added.at;
    });
    return added;
  }

  // keepAuto: a stand-in title, still to be replaced by a proper name.
  renameConversation(id, title, { keepAuto = false } = {}) {
    const clean = cut(String(title || "").trim(), 80);
    if (!clean) return;
    this.update((s) => {
      const convo = s.conversations.find((c) => c.id === id);
      if (!convo) return;
      convo.title = clean;
      if (!keepAuto) delete convo.autoTitle;
    });
  }

  // Adds chats exported from ChatGPT or Claude (see public/importer.js). Chats
  // imported before (same importKey) are skipped, so importing twice is safe.
  importConversations(list) {
    let added = 0;
    let skipped = 0;
    const names = { chatgpt: ["ChatGPT (imported)", "openai"], claude: ["Claude (imported)", "anthropic"] };
    this.update((s) => {
      const have = new Set(s.conversations.map((c) => c.importKey).filter(Boolean));
      for (const c of Array.isArray(list) ? list : []) {
        const key = typeof c?.importKey === "string" ? c.importKey.slice(0, 200) : null;
        const source = names[c?.source] ? c.source : null;
        const messages = (Array.isArray(c?.messages) ? c.messages : [])
          .filter((m) => (m?.role === "user" || m?.role === "assistant") && typeof m.content === "string" && m.content.trim())
          .map((m) => ({ role: m.role, content: m.content, at: Number(m.at) || undefined }));
        if (!messages.length || (key && have.has(key))) {
          skipped++;
          continue;
        }
        const updatedAt = Number(c.updatedAt) || messages[messages.length - 1].at || Date.now();
        s.conversations.push({
          id: crypto.randomUUID(),
          title: cut(String(c.title || "Imported chat"), 80),
          ...(source ? { source } : {}),
          ...(key ? { importKey: key } : {}),
          updatedAt,
          messages: messages.map((m) => ({
            id: crypto.randomUUID(),
            at: m.at || updatedAt,
            role: m.role,
            content: m.content,
            ...(m.role === "assistant" && source ? { label: names[source][0], provider: names[source][1], imported: true } : {}),
          })),
        });
        if (key) have.add(key);
        added++;
      }
    });
    return { added, skipped };
  }

  deleteConversation(id) {
    this.update((s) => {
      s.conversations = s.conversations.filter((c) => c.id !== id);
    });
  }
}
