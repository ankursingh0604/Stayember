// Stayember front end. Plain JS, no build step.
import { parseExport, readZipText } from "/importer.js";
import { createOnboarding } from "/onboarding.js";
import { md } from "/markdown.js";
import { copiedKey } from "/keys.js";
import { chainUsage, nearlyOut, NEARLY } from "/usage.js";
const $ = (sel) => document.querySelector(sel);
const el = (tag, props = {}, ...children) => {
  const node = Object.assign(document.createElement(tag), props);
  for (const c of children) if (c != null && c !== false) node.append(c);
  return node;
};
// Makes a clickable card or row work from the keyboard too.
const pressable = (node, onclick) => {
  node.tabIndex = 0;
  node.onclick = onclick;
  node.onkeydown = (e) => e.key === "Enter" && e.target === node && onclick(e);
  return node;
};
// Lists are redrawn every few seconds. Skipping a redraw that would change nothing keeps
// scroll positions, selected text and half-finished clicks.
const drawn = new Map();
const unchanged = (name, ...data) => {
  const sig = JSON.stringify(data);
  if (drawn.get(name) === sig) return true;
  drawn.set(name, sig);
  return false;
};
async function copyText(button, text, before, after) {
  try {
    await navigator.clipboard.writeText(text);
    button.textContent = after;
  } catch {
    button.textContent = "Couldn't copy";
  }
  setTimeout(() => (button.textContent = before), 1500);
}
// Limits can reset days from now, so a time on another day says which day.
const time = (t) => {
  const d = new Date(t);
  const today = d.toDateString() === new Date().toDateString();
  return d.toLocaleString([], { ...(today ? {} : { weekday: "short", month: "short", day: "numeric" }), hour: "numeric", minute: "2-digit" });
};
const clock = (t) => new Date(t).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false });
const when = (t) => new Date(t).toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
const left = (ms) => {
  const m = Math.max(0, Math.round(ms / 60000));
  if (m >= 1440) return `${Math.floor(m / 1440)}d ${Math.floor((m % 1440) / 60)}h`;
  return m >= 60 ? `${Math.floor(m / 60)}h ${m % 60}m` : `${m}m`;
};

// ---------------------------------------------------------------- brands and logos
const BRANDS = {
  claude: "Claude", openai: "ChatGPT", gemini: "Gemini", gemma: "Gemma", deepseek: "DeepSeek", zhipu: "GLM", qwen: "Qwen",
  meta: "Llama", kimi: "Kimi", moonshot: "Moonshot", mistral: "Mistral", nvidia: "NVIDIA", minimax: "MiniMax", xai: "Grok",
  groq: "Groq", openrouter: "OpenRouter", stayember: "Stayember free",
};
const MODEL_RULES = [
  ["deepseek", "deepseek"], ["glm", "zhipu"], ["z-ai", "zhipu"], ["thudm", "zhipu"], ["zhipu", "zhipu"], ["qwen", "qwen"], ["qwq", "qwen"],
  ["llama", "meta"], ["meta-", "meta"], ["kimi", "kimi"], ["moonshot", "kimi"], ["mistral", "mistral"], ["devstral", "mistral"],
  ["gemma", "gemma"], ["gemini", "gemini"], ["nemotron", "nvidia"], ["nvidia", "nvidia"], ["minimax", "minimax"], ["x-ai", "xai"],
  ["grok", "xai"], ["gpt-oss", "openai"], ["openai/", "openai"], ["anthropic/", "claude"], ["claude", "claude"], ["chatgpt", "openai"],
];
function brandOf(provider, model = "", label = "") {
  if (provider === "openai") return "openai";
  if (provider === "claude-code" || provider === "anthropic") return "claude";
  const m = `${model || ""} ${provider ? "" : label || ""}`.toLowerCase();
  if (provider === "gemini") return m.includes("gemma") ? "gemma" : "gemini";
  for (const [k, b] of MODEL_RULES) if (m.includes(k)) return b;
  if (provider === "zai") return "zhipu";
  if (provider === "groq") return "openai";
  if (provider === "local" || provider === "online" || /free online/i.test(label)) return "stayember";
  return "openrouter";
}
function logo(brand, size = 24) {
  const b = BRANDS[brand] ? brand : "openrouter";
  return el("span", { className: `logo s${size}`, title: BRANDS[b] }, el("img", { src: `/logos/${b}.svg`, alt: "" }));
}

// "claude-opus-5-6" -> "Claude Opus 5.6". Names that don't fit the pattern stay as reported.
function modelName(id) {
  const m = /^claude-([a-z]+)-(\d+)(?:-(\d{1,2}))?(?:-\d{8})?(?:\[\w+\])?$/.exec(id || "");
  return m ? `Claude ${m[1][0].toUpperCase()}${m[1].slice(1)} ${m[2]}${m[3] ? `.${m[3]}` : ""}` : id;
}
const EFFORTS = [
  ["", "Default", "The model's own setting"],
  ["off", "Off", "Answers right away, without thinking first"],
  ["on", "On", "Thinks before it answers"],
  ["minimal", "Minimal", "Barely thinks, quickest"],
  ["low", "Low", "Quick, uses the least"],
  ["medium", "Medium", "Balanced"],
  ["high", "High", "Thinks more"],
  ["xhigh", "Extra high", "For hard problems"],
  ["max", "Max", "Slowest, uses the most"],
];
const effortName = (level) => EFFORTS.find(([id]) => id === level)?.[1] || level;
const isSwitch = (levels) => !!levels?.includes("on"); // thinking on or off, no levels
const effortWord = (levels, level) => `${isSwitch(levels) ? "Thinking" : "Effort"}: ${effortName(level || "")}`;
const usedEffort = (level) => (level === "on" || level === "off" ? `Thinking ${level}` : `${effortName(level)} effort`);
// What a reply ran on: reported by Claude Code, or the level the service accepted.
const exactText = (x) => [x?.model && modelName(x.model), x?.effort && usedEffort(x.effort)].filter(Boolean).join(" · ");
function exactNode(x, provider) {
  const text = exactText(x);
  return text ? el("span", { className: "exact", textContent: text, title: provider === "claude-code" ? `Reported by Claude Code: ${[x.model, x.effort && `effort ${x.effort}`].filter(Boolean).join(", ")}` : "What this reply was set to" }) : null;
}

// Labels and one-line messages end without a full stop, including those from the server.
const plain = (text) => String(text ?? "").replace(/\. (Switched|Try) /g, (_, w) => `, ${w.toLowerCase()} `).replace(/(^|[^.])\.(["”)]?)$/, "$1$2");

// ---------------------------------------------------------------- state
const KEY_HELP = {
  anthropic: { title: "Connect the Claude API", help: 'Paste an Anthropic API key from the <a href="https://platform.claude.com/settings/keys" target="_blank" rel="noopener">Claude Console</a><br>Use is billed to your Anthropic account<br>To use your Claude Pro or Max plan instead, connect "Claude (your plan)"' },
};
const ACCOUNT_INFO = {
  openai: { brand: "openai", text: "Needs ChatGPT Plus or Pro, OpenAI doesn't allow this with the Free or Go plan" },
  "claude-code": { brand: "claude", text: "Runs your own Claude Code app, signed in with your Pro or Max plan" },
  gemini: { brand: "gemini", text: "Sign in with your Google account and copy one free key", connect: "Sign in with Google" },
  anthropic: { brand: "claude", text: "Anthropic API key, billed per use" },
};
const STATUS_TEXT = { queued: "Queued", running: "Working", waiting: "Waiting", paused: "Paused", done: "Done", failed: "Stopped" };
const MAIN = ["openai", "claude-code", "gemini", "anthropic"];
const TITLES = { chat: "Chat", agents: "Agents", settings: "Models and accounts" };

let state = null;
let chain = [];
let autoBackups = true;
let view = "chat";
let mode = "chat";
let currentConvo = null;
let currentTask = null;
let sending = false;
const modelCache = new Map();
const cooldownStart = new Map();

const connectedMain = () => MAIN.filter((p) => state.accounts[p].connected);
// Any connected account can be the main model, the free ones too.
const FREE_MAIN = ["openrouter", "zai", "groq", "local", "online"];
const connectedAll = () => [...connectedMain(), ...FREE_MAIN.filter((p) => state.accounts[p].connected)];

const OFFLINE = "Stayember isn't running on this computer, start it again and retry";
async function reach(path, options) {
  try {
    return await fetch(path, options);
  } catch (e) {
    if (e.name === "AbortError") throw e;
    throw Object.assign(new Error(OFFLINE), { offline: true });
  }
}
async function api(path, body) {
  const res = await reach(path, {
    method: body ? "POST" : "GET",
    headers: body ? { "Content-Type": "application/json" } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.error?.message || data.error || `Request failed (${res.status})`), { step: data.step });
  return data;
}

function notice(text, isError = false) {
  text = plain(text);
  const n = $("#notice");
  n.hidden = !text;
  n.replaceChildren(el("span", { textContent: text }));
  n.className = isError ? "error" : "";
  if (isError) {
    const x = el("button", { type: "button", textContent: "✕", title: "Close", onclick: () => (n.hidden = true) });
    x.setAttribute("aria-label", "Close message");
    n.append(x);
  }
  // The setup guide covers the page, so it shows problems too.
  $("#ob-note").textContent = isError ? text : "";
  if (text && !isError) setTimeout(() => n.textContent === text && (n.hidden = true), 6000);
}
// Any click whose request fails says so instead of doing nothing.
addEventListener("unhandledrejection", (e) => e.reason?.message && notice(e.reason.message, true));

// Everyone who wrote a part of a step or a result, in order.
const wrote = (x) => (x.continuedFrom ? `${x.continuedFrom} → ${x.model}` : x.model);
const modelText = (m) => (m.billed ? `${m.name} (needs billing)` : m.name);
async function modelsFor(provider) {
  if (modelCache.has(provider)) return modelCache.get(provider);
  const models = provider === "openrouter" ? (await api("/api/free-models")).models : (await api(`/api/models?provider=${provider}`)).models;
  modelCache.set(provider, models);
  return models;
}

// ---------------------------------------------------------------- background
(function background() {
  const c = $("#bg");
  const ctx = c.getContext("2d");
  const still = matchMedia("(prefers-reduced-motion: reduce)").matches;
  let w, h, pts;
  const make = () => {
    w = c.width = innerWidth * devicePixelRatio;
    h = c.height = innerHeight * devicePixelRatio;
    c.style.width = `${innerWidth}px`;
    c.style.height = `${innerHeight}px`;
    const n = Math.min(70, Math.round((innerWidth * innerHeight) / 22000));
    pts = Array.from({ length: n }, () => ({ x: Math.random() * w, y: Math.random() * h, vx: (Math.random() - 0.5) * 0.25, vy: (Math.random() - 0.5) * 0.25, r: Math.random() * 1.6 + 0.6 }));
  };
  const max = 150 * devicePixelRatio;
  const draw = () => {
    ctx.clearRect(0, 0, w, h);
    for (const p of pts) {
      p.x = (p.x + p.vx + w) % w;
      p.y = (p.y + p.vy + h) % h;
    }
    for (let i = 0; i < pts.length; i++) {
      for (let j = i + 1; j < pts.length; j++) {
        const a = pts[i], b = pts[j];
        const d = Math.hypot(a.x - b.x, a.y - b.y);
        if (d < max) {
          ctx.strokeStyle = `rgba(110,170,255,${0.11 * (1 - d / max)})`;
          ctx.lineWidth = devicePixelRatio * 0.7;
          ctx.beginPath();
          ctx.moveTo(a.x, a.y);
          ctx.lineTo(b.x, b.y);
          ctx.stroke();
        }
      }
    }
    for (const p of pts) {
      ctx.fillStyle = "rgba(92,225,230,.55)";
      ctx.beginPath();
      ctx.arc(p.x, p.y, p.r * devicePixelRatio, 0, 7);
      ctx.fill();
    }
  };
  make();
  addEventListener("resize", make);
  if (still) return draw();
  let last = 0;
  const loop = (t) => {
    requestAnimationFrame(loop);
    if (document.hidden || t - last < 40) return;
    last = t;
    draw();
  };
  requestAnimationFrame(loop);
})();

// ---------------------------------------------------------------- top bar
function renderTop() {
  $("#title-text").textContent = TITLES[view];
  const running = state.tasks.filter((t) => ["running", "queued", "waiting"].includes(t.status)).length;
  $("#title-sub").textContent =
    view === "chat" ? "Switches model by itself when a limit runs out" : view === "agents" ? `${running} active, ${state.tasks.length} in total` : "What Stayember uses, and in what order";
  const chip = $("#status-chip");
  if (!connectedAll().length) {
    chip.className = "chip off";
    chip.replaceChildren(el("span", { className: "dot" }), "No model connected");
    return;
  }
  const st = state.status;
  if (st.onBackup && st.lastUsed) {
    const mainCool = st.cooling.find((c) => c.key === state.primary?.provider);
    chip.className = "chip backup";
    chip.replaceChildren(
      el("span", { className: "dot" }),
      logo(brandOf(st.lastUsed.provider, st.lastUsed.model, st.lastUsed.label), 16),
      `On backup: ${st.lastUsed.label}${mainCool ? ` · main back at ${time(mainCool.until)}` : ""}`,
    );
  } else {
    const p = state.primary;
    const main = chain.find((n) => n.role === "main");
    const near = main && !main.coolingUntil ? nearlyOut(main.usage, time) : null;
    chip.className = `chip${near ? " near" : ""}`;
    // replaceChildren would write an empty piece out as "null".
    const parts = [
      el("span", { className: "dot" }),
      p ? logo(brandOf(p.provider, p.model), 16) : null,
      p ? `${state.accounts[p.provider]?.name}${p.name || p.model ? ` · ${p.name || p.model}` : ""}` : "Ready",
      near ? el("span", { className: "chip-use", title: near.text }, near.short, el("span", { className: "chip-reset", textContent: near.resets })) : null,
    ];
    chip.replaceChildren(...parts.filter(Boolean));
  }
}

// ---------------------------------------------------------------- side panel
function cdRing(key, until) {
  const now = Date.now();
  if (!cooldownStart.has(key) || cooldownStart.get(key).until !== until) cooldownStart.set(key, { from: now, until });
  const { from } = cooldownStart.get(key);
  const frac = Math.max(0, Math.min(1, (until - now) / Math.max(1, until - from)));
  const C = 2 * Math.PI * 12;
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", "0 0 30 30");
  svg.classList.add("cd");
  svg.innerHTML = `<circle class="tr" cx="15" cy="15" r="12"/><circle class="v" cx="15" cy="15" r="12" stroke-dasharray="${C}" stroke-dashoffset="${C * (1 - frac)}"/>`;
  return svg;
}

// What the next message will use comes first and always matches the Effort button.
// What the last reply really ran on is a separate, labelled line.
function chainFacts(n) {
  const facts = [];
  if (n.levels?.length) facts.push(el("span", { className: "exact", textContent: effortWord(n.levels, n.effort) }));
  const last = exactText(n.exact);
  if (last) facts.push(el("span", { className: "exact last", textContent: `Last reply: ${last}`, title: "What the latest reply ran on (a new setting applies from your next message)" }));
  return facts;
}

// What the service says is left, with a thin bar. Only some services report it.
const usageRow = (l) => el("div", { className: `use${l.percent >= NEARLY ? " near" : ""}` }, el("span", { textContent: l.text }), el("div", { className: "bar" }, el("i", { style: `width:${l.bar}%` })));

// A long list of free backups is folded. The models in use and the first few stay in view.
const FOLD = 6;
let allShown = false;

const COOL_TEXT = { gone: "No longer free", limit: "Out of usage", auth: "Needs you to sign in again", transient: "Not answering" };
const OUT_TEXT = { gone: "is no longer free", limit: "is out of usage", auth: "needs you to sign in again", transient: "isn't answering" };

function renderChain() {
  const box = $("#chain");
  if (!chain.length) {
    box.replaceChildren(el("div", { className: "dim small", textContent: "Connect a model in Models to see it here" }));
    drawn.delete("chain");
    return;
  }
  // Redrawn only when something on it changes, so a link or button can be used in peace.
  if (unchanged("chain", chain, autoBackups, allShown, Math.floor(Date.now() / (chain.some((n) => n.coolingUntil) ? 1000 : 60_000)))) return;
  const nodes = [];
  let backupN = 0;
  const anyActive = chain.some((n) => n.active);
  const usage = chainUsage(chain, time);
  const fold = chain.length > FOLD + 1 && !allShown;
  chain.forEach((n, i) => {
    if (n.role !== "main") backupN++;
    if (fold && i >= FOLD && !n.active) return;
    const active = n.active || (!anyActive && i === 0 && !n.coolingUntil);
    const cls = n.coolingUntil ? "cooling" : active ? "active" : "";
    const role = n.role === "main" ? "Main" : `Backup ${backupN}${autoBackups ? " · auto" : ""}`;
    const stateText = n.coolingUntil
      ? `${COOL_TEXT[n.coolingReason] || "Out of usage"} · ${n.coolingReason && n.coolingReason !== "limit" ? "next try" : "back"} ${time(n.coolingUntil)} (${left(n.coolingUntil - Date.now())})`
      : active
        ? "● In use"
        : "Ready";
    if (i > 0) nodes.push(el("div", { className: `link${chain[i - 1].coolingUntil || active ? " flow" : ""}` }));
    nodes.push(
      el(
        "div",
        { className: `node ${cls}` },
        logo(brandOf(n.provider, n.model, n.label), 32),
        el("div", { className: "info" }, el("div", { className: "role", textContent: role }), el("div", { className: "label", textContent: n.label }), el("div", { className: "state", textContent: stateText }), ...usage[i].map(usageRow), n.provider === "openai" ? el("a", { className: "use-link", href: "https://chatgpt.com/settings/usage", target: "_blank", rel: "noopener", textContent: "See what's left in ChatGPT" }) : null, ...chainFacts(n)),
        n.coolingUntil ? cdRing(`${n.provider}:${n.model}`, n.coolingUntil) : null,
      ),
    );
  });
  if (chain.length > FOLD + 1) {
    const more = el("button", { type: "button", className: "fm-link", textContent: allShown ? "Show fewer" : `Show all ${chain.length} models` });
    more.setAttribute("aria-expanded", String(allShown));
    more.onclick = () => {
      allShown = !allShown;
      drawn.delete("chain");
      renderChain();
      $("#chain .fm-link")?.focus();
    };
    nodes.push(more);
  }
  box.replaceChildren(...nodes);
}

function renderTelemetry() {
  const ready = chain.filter((n) => !n.coolingUntil).length;
  const active = state.tasks.filter((t) => ["running", "queued", "waiting"].includes(t.status)).length;
  const day = Date.now() - 86400000;
  const switches = state.activity.filter((a) => a.type === "switch" && a.at > day).length;
  const stat = (v, label) => el("div", { className: "stat" }, el("b", { textContent: v }), el("span", { textContent: label }));
  $("#telemetry").replaceChildren(stat(`${ready}/${chain.length}`, "models ready"), stat(String(active), active === 1 ? "agent active" : "agents active"), stat(String(switches), switches === 1 ? "switch in 24h" : "switches in 24h"));
}

function taskBrand(t) {
  const l = t.last;
  return l && (l.provider || l.model) ? brandOf(l.provider, l.modelId, l.model) : brandOf(state.primary?.provider, state.primary?.model);
}

function renderMiniAgents() {
  if (unchanged("mini", state.tasks, state.primary)) return;
  const order = { running: 0, waiting: 1, queued: 2, paused: 3, failed: 4, done: 5 };
  const list = state.tasks.slice().sort((a, b) => (order[a.status] ?? 9) - (order[b.status] ?? 9) || b.updatedAt - a.updatedAt).slice(0, 4);
  if (!list.length) return $("#mini-agents").replaceChildren(el("div", { className: "dim small", textContent: "No agents yet, choose Agent task in the chat box to start one" }));
  $("#mini-agents").replaceChildren(
    ...list.map((t) => {
      const pct = t.status === "done" ? 100 : t.total ? Math.round((t.done / t.total) * 100) : 4;
      const item = el(
        "div",
        { className: "mini" },
        logo(taskBrand(t), 24),
        el("div", { className: "g" }, el("div", { textContent: t.goal }), el("div", { className: "bar" }, el("i", { style: `width:${pct}%` }))),
        el("span", { className: `status ${t.status}` }, el("i"), STATUS_TEXT[t.status]),
      );
      return pressable(item, () => {
        currentTask = t.id;
        show("agents");
      });
    }),
  );
}

function renderEvents() {
  const items = state.activity.slice(0, 20).map((a) => ({ at: a.at, type: a.type, text: a.text }));
  for (const t of state.tasks) if (t.last) items.push({ at: t.last.at, type: "task", text: `Agent: ${t.last.text}` });
  items.sort((a, b) => b.at - a.at);
  const list = items.slice(0, 25);
  if (!list.length) list.push({ at: Date.now(), type: "", text: "Waiting for activity…" });
  const mark = { switch: "⇄", back: "↺", out: "✕", task: "▸" };
  $("#events").replaceChildren(
    ...list.map((e) => el("li", { className: e.type }, el("span", { className: "t", textContent: clock(e.at) }), el("span", { className: "x", textContent: mark[e.type] || "·" }), el("span", { textContent: plain(e.text) }))),
  );
}

function renderPanel() {
  renderChain();
  renderTelemetry();
  renderMiniAgents();
  renderEvents();
}

// ---------------------------------------------------------------- chat
function renderConvos() {
  const q = $("#convo-search").value.trim().toLowerCase();
  const list = state.conversations.filter((c) => !q || c.title.toLowerCase().includes(q));
  if (unchanged("convos", list, currentConvo, q)) return;
  $("#convo-list").replaceChildren(
    ...list.slice(0, 300).map((c) => {
      const rename = el("button", { title: "Rename", textContent: "✎" });
      const del = el("button", { title: "Delete", textContent: "✕" });
      rename.setAttribute("aria-label", `Rename ${c.title}`);
      del.setAttribute("aria-label", `Delete ${c.title}`);
      rename.onclick = async (e) => {
        e.stopPropagation();
        const title = prompt("Rename chat", c.title);
        if (!title?.trim()) return;
        state = await api(`/api/conversations/${c.id}`, { action: "rename", title });
        renderConvos();
      };
      del.onclick = async (e) => {
        e.stopPropagation();
        if (!confirm(`Delete "${c.title}"?`)) return;
        state = await api(`/api/conversations/${c.id}`, { action: "delete" });
        if (live?.id === c.id) abort?.abort();
        if (currentConvo === c.id) newChat();
        renderConvos();
      };
      const item = el(
        "div",
        { className: `convo${c.id === currentConvo ? " active" : ""}`, title: c.title },
        c.source ? logo(c.source === "chatgpt" ? "openai" : "claude", 16) : null,
        el("span", { className: "t", textContent: c.title }),
        el("span", { className: "acts" }, rename, del),
      );
      return pressable(item, () => {
        showChats(false);
        openConversation(c.id);
      });
    }),
    ...(list.length ? [] : [el("div", { className: "dim small", style: "padding:6px 10px", textContent: q ? "No chat title matches that" : "Your chats will show here" })]),
    ...(list.length > 300 ? [el("div", { className: "dim small", style: "padding:6px 10px", textContent: `${list.length - 300} more, search to find them` })] : []),
  );
}
$("#convo-search").oninput = () => renderConvos();

// ---------------------------------------------------------------- import ChatGPT / Claude history
$("#import-btn").onclick = $("#import-btn-2").onclick = () => $("#import-input").click();
$("#import-input").onchange = async (e) => {
  const file = e.target.files[0];
  e.target.value = "";
  if (!file) return;
  notice(`Reading ${file.name}…`);
  try {
    const text = /\.zip$/i.test(file.name) ? await readZipText(await file.arrayBuffer()) : await file.text();
    const { source, conversations } = parseExport(JSON.parse(text));
    // Send in batches so one huge export doesn't become one huge request.
    let added = 0;
    let skipped = 0;
    let batch = [];
    let size = 0;
    const flush = async () => {
      if (!batch.length) return;
      const r = await api("/api/import", { conversations: batch });
      added += r.added;
      skipped += r.skipped;
      state = r.state;
      batch = [];
      size = 0;
      notice(`Importing… ${added + skipped} of ${conversations.length}`);
    };
    for (const c of conversations) {
      batch.push(c);
      size += c.messages.reduce((n, m) => n + m.content.length, 0);
      if (size > 4_000_000 || batch.length >= 200) await flush();
    }
    await flush();
    const name = source === "chatgpt" ? "ChatGPT" : "Claude";
    notice(`Imported ${added} ${name} chat${added === 1 ? "" : "s"}${skipped ? ` (${skipped} were already here or empty)` : ""}, open any of them to keep going`);
    if (view !== "chat") show("chat");
    else renderConvos();
  } catch (err) {
    notice(err instanceof SyntaxError ? "That file can't be read, pick the export .zip or conversations.json" : err.message, true);
  }
};

const SUGGESTIONS = [
  { tag: "Research", text: "Compare the 3 best note-taking apps for students and recommend one" },
  { tag: "Write", text: "Draft a short, friendly cold email asking for an internship interview" },
  { tag: "Explain", text: "Explain how vector embeddings work, with a simple example" },
  { tag: "Agent task", text: "Plan a 7-day study schedule for learning SQL from zero", task: true },
];

function hero() {
  const outer = ["claude", "openai", "gemini", "deepseek"];
  const inner = ["zhipu", "qwen", "kimi", "meta"];
  const orbit = (brands, dur, cls) =>
    brands.map((b, i) => {
      const delay = `${(-dur * i) / brands.length}s`;
      const lg = logo(b, cls ? 32 : 40);
      lg.firstChild.style.cssText = `animation-duration:${dur}s;animation-delay:${delay}`;
      return el("div", { className: `orbiter ${cls}`, style: `animation-duration:${dur}s;animation-delay:${delay}` }, lg);
    });
  const chips = SUGGESTIONS.map((s) => {
    const b = el("button", { className: "suggest", type: "button" }, el("b", { textContent: s.tag }), s.text);
    b.onclick = () => {
      setMode(s.task ? "task" : "chat");
      $("#input").value = s.text;
      autosize();
      $("#input").focus();
    };
    return b;
  });
  return el(
    "div",
    { className: "hero" },
    el("div", { className: "orbit-wrap" }, el("div", { className: "ring" }), el("div", { className: "ring r2" }), el("div", { className: "ring r3" }), el("div", { className: "core" }), ...orbit(outer, 48, ""), ...orbit(inner, 30, "inner")),
    el("h2", {}, "Chat that ", el("span", { className: "g", textContent: "keeps going" }), " when your limit runs out"),
    el("p", { textContent: "If your Claude or ChatGPT plan runs out in the middle of something, a backup model picks it up, and Stayember switches back when your limit resets" }),
    el("div", { className: "suggests" }, ...chips),
  );
}

function assistantNode(m, streaming = false) {
  const brand = brandOf(m.provider, m.model, m.label);
  const tier = m.imported ? "imported" : m.tier ? (m.tier === "main" ? "main" : "backup") : /\(free\)$/.test(m.label || "") ? "backup" : m.label ? "main" : null;
  const body = el("div", { className: "body rich" });
  body.innerHTML = md(m.content);
  const copy = el("button", { type: "button", textContent: "copy" });
  copy.onclick = () => copyText(copy, m.content, "copy", "copied");
  return el(
    "div",
    { className: `msg assistant${streaming ? " streaming" : ""}` },
    el("div", { className: "avatar" }, logo(brand, 40)),
    el(
      "div",
      { className: "content" },
      el("div", { className: "meta-line" }, el("span", { className: "who", textContent: m.continuedFrom ? `${m.continuedFrom} → ${m.label}` : m.label || "Stayember" }), tier ? el("span", { className: `tag ${tier}`, textContent: tier }) : null),
      body,
      streaming ? null : el("div", { className: "msg-foot" }, m.stopped ? el("span", { className: "exact", textContent: m.failed ? "Cut short" : "Stopped early" }) : null, exactNode(m.exact, m.provider), el("div", { className: "msg-tools" }, copy, m.failed ? retryButton() : null)),
    ),
  );
}
// Attached files are stored inside the message text; show them as small chips you can open.
const ATTACH_RE = /\n*\[Attached file: ([^\]\n]+)\]\n```\n([\s\S]*?)\n```/g;
// Web addresses in the user's own message, as links. Everything else stays plain text.
const linked = (text) =>
  text.split(/(https?:\/\/[^\s<>"']*[^\s<>"'.,;:!?)\]}])/).map((part, i) => (i % 2 ? el("a", { href: part, target: "_blank", rel: "noopener noreferrer", textContent: part }) : part));
function userNode(m) {
  const files = [...m.content.matchAll(ATTACH_RE)];
  const text = m.content.replace(ATTACH_RE, "").trim();
  const chips = files.map(([, name, body]) => el("details", { className: "att-msg" }, el("summary", { textContent: `📄 ${name}` }), el("pre", { textContent: body })));
  return el("div", { className: "msg user" }, el("div", { className: "body" }, ...linked(text), ...chips, ...(m.files || []).map(fileCard)));
}
// A sent file. Opening it shows what Stayember read, which is what the models get.
function fileCard(f) {
  const pre = el("pre", { textContent: "Loading…" });
  const box = el("details", { className: `att-msg ${f.status}` }, el("summary", { textContent: `${FILE_ICON[f.status] || "📄"} ${f.name} · ${fileLine(f)}` }), ...(f.notes || []).map((n) => el("div", { className: "att-note", textContent: plain(n) })), pre);
  box.ontoggle = async () => {
    if (!box.open || box.dataset.loaded) return;
    box.dataset.loaded = "1";
    try {
      const { text, chars } = await api(`/api/files/${f.id}/text`);
      pre.textContent = text ? `${text}${chars > text.length ? `\n\n… ${chars.toLocaleString()} characters in all, showing the first ${text.length.toLocaleString()}` : ""}` : "No text was read from this file";
    } catch (err) {
      pre.textContent = plain(err.message);
    }
  };
  return box;
}
const retryButton = () => el("button", { type: "button", className: "retry", textContent: "Try again", onclick: retryReply });
// Shown in place of a reply that never came.
const failedNode = (text) =>
  el("div", { className: "msg assistant error" }, el("div", { className: "avatar" }, logo("stayember", 40)), el("div", { className: "content" }, el("div", { className: "body", textContent: text }), el("div", { className: "msg-foot" }, el("div", { className: "msg-tools" }, retryButton()))));
function retryReply() {
  if (sending || !currentConvo) return;
  // Clear the failed attempt: everything after the user's last message.
  const mine = [...document.querySelectorAll("#messages > .msg.user")].pop();
  while (mine?.nextSibling) mine.nextSibling.remove();
  send("", [], true);
}
const messageNode = (m) => (m.role === "user" ? userNode(m) : assistantNode(m));

function newChat() {
  currentConvo = null;
  opening++;
  showChats(false);
  $("#messages").replaceChildren(hero());
  renderConvos();
  $("#input").focus();
}

// The reply being written now: { id: its chat, nodes: what it added after the saved messages }.
// Kept so leaving the chat and coming back still shows it.
let live = null;
let opening = 0; // only the last chat clicked may open
async function openConversation(id) {
  const run = ++opening;
  const c = await api(`/api/conversations/${id}`);
  if (run !== opening) return;
  currentConvo = id;
  $("#messages").replaceChildren(...c.messages.map(messageNode), ...(live?.id === id ? live.nodes : []));
  if (!c.messages.length) $("#messages").replaceChildren(hero());
  else if (c.messages.at(-1).role === "user" && !c.writing && live?.id !== id) $("#messages").append(failedNode("This message didn't get a reply"));
  scrollDown();
  renderConvos();
}

// Follows the reply as it's written, unless the user has scrolled up to read.
let follow = true;
let lastTop = 0;
$("#messages").addEventListener("scroll", () => {
  const m = $("#messages");
  if (m.scrollHeight - m.scrollTop - m.clientHeight < 40) follow = true;
  else if (m.scrollTop < lastTop - 2) follow = false;
  lastTop = m.scrollTop;
});
function scrollDown(always = true) {
  if (always) follow = true;
  if (!follow) return;
  const m = $("#messages");
  m.scrollTo({ top: m.scrollHeight, behavior: "instant" });
}

function handoff(text) {
  return el("div", { className: "handoff" }, el("span", { textContent: "⇄" }), el("span", { textContent: text }), el("span", { className: "arrow" }));
}

let abort = null;
function setSending(on) {
  sending = on;
  const b = $("#send");
  b.classList.toggle("stop", on);
  b.setAttribute("aria-label", on ? "Stop" : "Send");
  b.innerHTML = on ? '<svg viewBox="0 0 24 24"><rect x="7" y="7" width="10" height="10" rx="2"/></svg>' : '<svg viewBox="0 0 24 24"><path d="M5 12h13M13 6l6 6-6 6"/></svg>';
}

async function send(text, sentFiles = [], retry = false) {
  const files = sentFiles.map((f) => f.id);
  setSending(true);
  abort = new AbortController();
  notice("");
  const box = $("#messages");
  const startedIn = currentConvo;
  const startedAt = opening;
  const p = state.primary;
  const bubble = assistantNode({ content: "", provider: p?.provider, model: p?.model, label: "" }, true);
  const bodyNode = bubble.querySelector(".body");
  const who = bubble.querySelector(".who");
  who.textContent = "";
  bodyNode.replaceChildren(el("div", { className: "routing" }, el("span", { className: "scan" }), "Sending…"));
  let reply = "";
  let pending = false;
  let ended = false; // a reply or an error arrived
  const served = {}; // who is writing: { label, provider, model, tier }
  let doneIn = null; // the finished reply and its chat
  // Lines such as "switching model" go above the reply, also while another chat is open.
  const above = (node) => {
    if (live) live.nodes.splice(-1, 0, node);
    if (bubble.isConnected) bubble.before(node);
  };
  // Puts the final version in place of the reply being written.
  const finish = (node) => {
    ended = true;
    bubble.replaceWith(node);
    if (live) live.nodes = [];
  };
  const paint = () => {
    if (pending) return;
    pending = true;
    requestAnimationFrame(() => {
      pending = false;
      if (ended || !reply) return; // it finished, stopped or restarted before this frame
      bodyNode.innerHTML = md(reply, { streaming: true });
      // The cursor goes after the last word, also inside nested lists, quotes and tables.
      let tail = bodyNode;
      while (tail.lastElementChild?.matches("p, h3, h4, ul, ol, li, blockquote, .table-wrap, table, thead, tbody, tr, th, td")) tail = tail.lastElementChild;
      tail.append(el("span", { className: "cursor" }));
      if (bubble.isConnected) scrollDown(false);
    });
  };
  try {
    const res = await reach("/api/chat", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ conversationId: currentConvo, ...(retry ? { retry } : { text, files }) }), signal: abort.signal });
    if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || "Request failed");
    const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
    let buf = "";
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += value;
      let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        if (!line) continue;
        const ev = JSON.parse(line);
        if (ev.type === "start") {
          live = { id: ev.conversationId, nodes: [bubble] };
          if (ev.carry) {
            // Finishing a reply that was cut short: start from its text.
            reply = ev.carry;
            who.textContent = served.label = ev.carryLabel || "";
            paint();
          }
          // Unless another chat was opened in the meantime.
          if (currentConvo === startedIn && opening === startedAt) {
            currentConvo = ev.conversationId;
            box.querySelector(".hero")?.remove();
            box.append(...(ev.userMessage ? [userNode(ev.userMessage)] : []), bubble);
            scrollDown();
          }
          refresh().catch(() => {}); // so a new chat is in the list while its first reply is written
        } else if (ev.type === "reading") {
          bubble.querySelector(".avatar").replaceChildren(logo(brandOf(ev.provider, ev.model, ev.label), 40));
          bodyNode.replaceChildren(el("div", { className: "routing" }, el("span", { className: "scan" }), `${ev.label} is reading ${ev.file} (${ev.from}% to ${ev.to}%)…`));
        } else if (ev.type === "using") {
          bubble.querySelector(".avatar").replaceChildren(logo(brandOf(ev.provider, ev.model, ev.label), 40));
          Object.assign(served, { label: ev.label, provider: ev.provider, model: ev.model, tier: ev.role });
          who.textContent = ev.continuing && ev.from ? `${ev.from} → ${ev.label}` : ev.label;
          const meta = bubble.querySelector(".meta-line");
          meta.querySelector(".tag")?.remove();
          meta.append(el("span", { className: `tag ${ev.role === "main" ? "main" : "backup"}`, textContent: ev.role === "main" ? "main" : "backup" }));
          const prevAssistant = [...box.querySelectorAll(".msg.assistant")].filter((n) => n !== bubble).pop();
          if (ev.role !== "main" && p && !prevAssistant?.querySelector(".tag.backup") && live?.nodes.length === 1)
            above(handoff(`${state.accounts[p.provider]?.name || "Main model"} ${OUT_TEXT[ev.because] || "isn't available"}, continuing on ${ev.label}`));
          refreshChain();
        } else if (ev.type === "delta" || ev.type === "replace") {
          reply = ev.type === "delta" ? reply + ev.text : ev.text;
          paint();
        } else if (ev.type === "handoff") {
          // The model ran out mid-reply: keep the text, the next model finishes it.
          above(handoff(`${ev.from || "The model"} ${ev.limit ? "ran out of usage" : "stopped"} mid-reply, the reply is carried on from there`));
        } else if (ev.type === "reset") {
          reply = "";
          above(handoff("The model stopped before writing anything, the next one is taking over"));
          bodyNode.replaceChildren(el("div", { className: "routing" }, el("span", { className: "scan" }), "Switching model…"));
        } else if (ev.type === "done") {
          doneIn = { id: live?.id, node: assistantNode(ev.message) };
          finish(doneIn.node);
          refreshChain();
        } else if (ev.type === "error") {
          const msg = ev.kind === "out" && ev.nextTryAt ? `${plain(ev.message)}, try again after ${time(ev.nextTryAt)}` : plain(ev.message);
          const failed = ev.kept ? assistantNode(ev.kept) : failedNode(msg);
          finish(failed);
          if (ev.kept) failed.querySelector(".body").after(el("div", { className: "cut-note", textContent: msg }));
        }
      }
    }
    if (!ended) throw new Error("connection lost");
  } catch (e) {
    if (ended) return; // the reply is already in place
    ended = true;
    if (live) {
      // It had started: keep what was written on screen and say why it stopped.
      const lost = e.name !== "AbortError";
      if (reply.trim()) bubble.replaceWith(assistantNode({ ...served, content: reply, stopped: true, failed: lost || retry }));
      else if (lost) bubble.replaceWith(failedNode("The connection to Stayember was lost"));
      else bubble.replaceWith(failedNode("Stopped before it wrote anything"));
    } else {
      if (retry && startedIn && currentConvo === startedIn) openConversation(startedIn).catch(() => {});
      // It was never sent: give the message and files back.
      if (!$("#input").value) $("#input").value = text;
      attached = [...sentFiles, ...attached];
      autosize();
      renderAttachments();
      if (e.name !== "AbortError") notice(e.message, true);
    }
  } finally {
    abort = null;
    live = null;
    setSending(false);
    await refresh().catch(() => {});
    // The chat was reopened at the very moment the reply finished: load it with the reply.
    if (doneIn && currentConvo === doneIn.id && !doneIn.node.isConnected && view === "chat") await openConversation(doneIn.id).catch(() => {});
    else if (bubble.isConnected || doneIn?.node.isConnected) scrollDown(false);
  }
}

// composer
function autosize() {
  const t = $("#input");
  t.style.height = "auto";
  t.style.height = `${Math.min(240, t.scrollHeight)}px`;
}
function setMode(m) {
  mode = m;
  for (const b of document.querySelectorAll(".seg-btn")) b.classList.toggle("active", b.dataset.mode === m);
  $("#composer").classList.toggle("task", m === "task");
  $("#input").placeholder = m === "task" ? "Describe a whole job for an agent to work through, even while you're away" : "Ask anything…";
  $("#composer-hint").textContent = m === "task" ? "Runs in the background · Enter to start" : "Enter to send · Shift+Enter for a new line";
}
for (const b of document.querySelectorAll(".seg-btn")) b.onclick = () => setMode(b.dataset.mode);
$("#input").oninput = autosize;
$("#input").onkeydown = (e) => {
  // While a Hindi or other input tool is composing, Enter accepts its suggestion.
  if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    if (!sending) $("#composer").requestSubmit();
  }
};
// attachments: any file. Stayember reads each one on this computer as soon as it's added.
let attached = []; // { name, size, id?, status: "sending" | "reading" | "read" | "partial" | "unreadable", progress, detail, notes }
let sendWhenRead = false;
const busyFiles = () => attached.filter((f) => f.status === "sending" || f.status === "reading");
const fileSize = (n) => (n >= 2 ** 30 ? `${(n / 2 ** 30).toFixed(1)} GB` : n >= 2 ** 20 ? `${(n / 2 ** 20).toFixed(1)} MB` : n >= 1024 ? `${Math.round(n / 1024)} KB` : `${n} bytes`);
const FILE_ICON = { unreadable: "⚠", partial: "◐" };
function fileLine(f) {
  if (f.status === "sending") return f.progress || "Adding…";
  if (f.status === "reading") return f.progress || "Reading…";
  if (f.status === "unreadable") return "Couldn't be read";
  return `${f.status === "partial" ? "Partly read" : "Read"} · ${f.detail || fileSize(f.size)}`;
}
function renderAttachments() {
  const box = $("#attachments");
  box.hidden = !attached.length;
  box.replaceChildren(
    ...attached.map((f) => {
      const x = el("button", { type: "button", textContent: "✕", title: "Remove" });
      x.setAttribute("aria-label", `Remove ${f.name}`);
      x.onclick = () => {
        attached = attached.filter((o) => o !== f);
        f.abort?.abort();
        if (f.id) api(`/api/files/${f.id}`, { action: "delete" }).catch(() => {});
        renderAttachments();
        sendIfReady();
      };
      const working = f.status === "sending" || f.status === "reading";
      return el(
        "span",
        { className: `att ${f.status}`, title: (f.notes || []).map(plain).join("\n") },
        working ? el("span", { className: "scan" }) : FILE_ICON[f.status] || "📄",
        el("span", { className: "att-text" }, el("b", { textContent: f.name }), el("span", { className: "att-state", textContent: fileLine(f) }), !working && f.status !== "read" && f.notes?.[0] ? el("span", { className: "att-note", textContent: plain(f.notes[0]) }) : null),
        x,
      );
    }),
  );
  if (sendWhenRead) $("#composer-hint").textContent = `Sending as soon as ${busyFiles().length === 1 ? "the file is" : "the files are"} read…`;
}
async function addFile(file) {
  const f = { name: file.name || "pasted file", size: file.size, status: "sending", abort: new AbortController() };
  attached.push(f);
  renderAttachments();
  try {
    const res = await fetch(`/api/files?name=${encodeURIComponent(f.name)}`, { method: "POST", headers: { "Content-Type": "application/octet-stream" }, body: file, signal: f.abort.signal });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || "Stayember didn't accept the file");
    Object.assign(f, data);
    while (f.status === "reading" && attached.includes(f)) {
      renderAttachments();
      await new Promise((r) => setTimeout(r, 500));
      if (attached.includes(f)) Object.assign(f, { progress: "" }, await api(`/api/files/${f.id}`));
    }
  } catch (err) {
    if (!attached.includes(f)) return;
    if (f.id) Object.assign(f, { status: "unreadable", notes: [err.message] });
    else {
      attached = attached.filter((o) => o !== f);
      notice(`${f.name} couldn't be added (${plain(err.message)}). If it's a folder, zip it first`, true);
    }
  }
  renderAttachments();
  sendIfReady();
}
function sendIfReady() {
  if (!sendWhenRead || busyFiles().length) return;
  sendWhenRead = false;
  setMode(mode);
  if (!sending) $("#composer").requestSubmit();
}
$("#attach").onclick = () => $("#attach-input").click();
$("#attach-input").onchange = (e) => {
  for (const file of e.target.files) addFile(file);
  e.target.value = "";
};
// Drop files anywhere on the chat, or paste them (screenshots too).
const chatView = $("#view-chat");
let dragDepth = 0;
const hasFiles = (e) => [...(e.dataTransfer?.types || [])].includes("Files");
chatView.addEventListener("dragenter", (e) => hasFiles(e) && (dragDepth++, chatView.classList.add("dropping")));
chatView.addEventListener("dragleave", (e) => hasFiles(e) && --dragDepth <= 0 && ((dragDepth = 0), chatView.classList.remove("dropping")));
window.addEventListener("dragover", (e) => hasFiles(e) && e.preventDefault());
window.addEventListener("drop", (e) => {
  if (!hasFiles(e)) return;
  e.preventDefault(); // otherwise the browser leaves Stayember to open the file
  dragDepth = 0;
  chatView.classList.remove("dropping");
  if (view === "chat") for (const file of e.dataTransfer.files) addFile(file);
});
$("#input").addEventListener("paste", (e) => {
  const files = [...(e.clipboardData?.files || [])];
  // Copied text from Office also carries a picture of itself; the text is what was meant.
  if (!files.length || e.clipboardData.getData("text/plain")) return;
  e.preventDefault();
  files.forEach(addFile);
});

$("#composer").onsubmit = async (e) => {
  e.preventDefault();
  if (sending) return abort?.abort();
  const text = $("#input").value.trim();
  if (!text && !attached.length) return;
  if (!connectedAll().length && !chain.length) return openOnboarding();
  if (mode === "task" && !text) return notice("Say what the agent should do with the files", true);
  if (busyFiles().length) {
    sendWhenRead = !sendWhenRead; // a second press cancels
    if (!sendWhenRead) setMode(mode);
    return renderAttachments();
  }
  const files = attached;
  attached = [];
  renderAttachments();
  $("#input").value = "";
  autosize();
  if (mode === "task") return launchTask(text, files);
  send(text, files);
};
$("#new-chat").onclick = newChat;

// model picker
function renderModelChip() {
  const chip = $("#model-chip");
  const p = state.primary;
  if (!p || !state.accounts[p.provider]?.connected) {
    chip.replaceChildren(logo("openrouter", 24), el("span", { className: "name", textContent: "Connect a model" }), el("span", { className: "caret", textContent: "▾" }));
    return;
  }
  const brand = BRANDS[brandOf(p.provider, p.model)];
  const name = p.name || p.model || "";
  const text = !name ? state.accounts[p.provider].name : name.toLowerCase().includes(brand.toLowerCase()) ? name : `${brand} · ${name}`;
  chip.replaceChildren(logo(brandOf(p.provider, p.model), 24), el("span", { className: "name", textContent: text }), el("span", { className: "caret", textContent: "▾" }));
}
// effort picker: the levels the main model takes, or thinking on and off. Models with neither
// don't get one.
const mainNode = () => chain.find((n) => n.role === "main" && n.provider === state.primary?.provider && (n.model || "") === (state.primary?.model || ""));
function renderEffortChip() {
  const chip = $("#effort-chip");
  const main = mainNode();
  chip.hidden = !main?.levels?.length;
  if (chip.hidden) $("#effort-menu").hidden = true;
  else chip.replaceChildren(el("span", { className: "name", textContent: effortWord(main.levels, main.effort) }), el("span", { className: "caret", textContent: "▾" }));
}
$("#effort-chip").onclick = (e) => {
  e.stopPropagation();
  $("#model-menu").hidden = true;
  const menu = $("#effort-menu");
  if (!menu.hidden) return (menu.hidden = true);
  const main = mainNode();
  if (!main?.levels?.length) return;
  const claude = main.provider === "claude-code";
  const current = main.effort || "";
  menu.replaceChildren(
    el("div", { className: "pop-group", textContent: `${BRANDS[brandOf(main.provider, main.model)]} ${isSwitch(main.levels) ? "thinking" : "effort"}` }),
    ...EFFORTS.filter(([id]) => !id || main.levels.includes(id)).map(([id, name, sub]) => {
      const on = id === current;
      const item = el("button", { type: "button", className: `pop-item${on ? " on" : ""}` }, el("span", {}, name, el("span", { className: "sub", textContent: sub })), on ? el("span", { className: "check", textContent: "✓" }) : null);
      item.onclick = async () => {
        menu.hidden = true;
        try {
          state = await api("/api/settings", { effort: { provider: main.provider, level: id } });
          renderAll();
          await refreshChain();
        } catch (err) {
          notice(err.message, true);
        }
      };
      return item;
    }),
    el("div", { className: "pop-note", textContent: `Applies from your next message, in chats and agent tasks${claude ? "\nIf a model doesn't have the level you pick, Claude Code uses the closest lower one" : ""}\nThe line under each reply shows what was used` }),
  );
  menu.hidden = false;
};
$("#model-chip").onclick = async (e) => {
  e.stopPropagation();
  $("#effort-menu").hidden = true;
  const menu = $("#model-menu");
  if (!menu.hidden) return (menu.hidden = true);
  menu.hidden = false;
  const connected = connectedAll();
  if (!connected.length) {
    menu.hidden = true;
    return openOnboarding();
  }
  menu.replaceChildren(el("div", { className: "pop-group", textContent: "Loading models…" }));
  const parts = [];
  for (const prov of connected) {
    parts.push(el("div", { className: "pop-group" }, logo(brandOf(prov), 16), state.accounts[prov].name));
    try {
      for (const m of await modelsFor(prov)) {
        const on = state.primary?.provider === prov && (state.primary?.model || "") === (m.id || "");
        const item = el("button", { type: "button", className: `pop-item${on ? " on" : ""}` }, logo(brandOf(prov, m.id), 24), modelText(m), on ? el("span", { className: "check", textContent: "✓" }) : null);
        item.onclick = async () => {
          state = await api("/api/primary", { provider: prov, model: m.id, name: m.name });
          menu.hidden = true;
          renderAll();
          refreshChain();
        };
        parts.push(item);
      }
    } catch (err) {
      parts.push(el("div", { className: "dim small", style: "padding:4px 10px", textContent: `Couldn't load models: ${plain(err.message)}` }));
    }
  }
  parts.push(popLink());
  menu.replaceChildren(...parts);
};
function popLink() {
  const b = el("button", { type: "button", className: "pop-item", textContent: "Manage accounts and backups" });
  b.onclick = () => {
    $("#model-menu").hidden = true;
    show("settings");
  };
  return b;
}
document.addEventListener("keydown", (e) => {
  if (e.key !== "Escape") return;
  for (const id of ["#model-menu", "#effort-menu"]) $(id).hidden = true;
  showChats(false);
  $("#app").classList.remove("show-panel");
});
document.addEventListener("click", (e) => {
  for (const id of ["#model-menu", "#effort-menu"]) if (!$(id).contains(e.target)) $(id).hidden = true;
});

// ---------------------------------------------------------------- agents
async function launchTask(goal, files = [], from = $("#input")) {
  try {
    const { task, state: s } = await api("/api/tasks", { goal, files: files.map((f) => f.id) });
    state = s;
    currentTask = task.id;
    setMode("chat");
    show("agents");
    notice("Agent started, it keeps working even if you close this page");
  } catch (err) {
    // Give the text and files back so nothing has to be typed again.
    if (!from.value) from.value = goal;
    attached = [...files, ...attached];
    autosize();
    renderAttachments();
    notice(err.message, true);
  }
}
$("#task-form").onsubmit = (e) => {
  e.preventDefault();
  const goal = $("#task-goal").value.trim();
  if (!goal) return;
  $("#task-goal").value = "";
  launchTask(goal, [], $("#task-goal"));
};

function ringProgress(pct, brand) {
  const C = 2 * Math.PI * 19;
  const wrap = el("div", { className: "ring-prog" });
  wrap.innerHTML = `<svg viewBox="0 0 44 44"><defs><linearGradient id="rg" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#5ce1e6"/><stop offset="1" stop-color="#8b7cff"/></linearGradient></defs><circle class="track" cx="22" cy="22" r="19"/><circle class="val" cx="22" cy="22" r="19" stroke-dasharray="${C}" stroke-dashoffset="${C * (1 - pct / 100)}"/></svg>`;
  wrap.append(logo(brand, 24));
  return wrap;
}

function renderAgentGrid() {
  const grid = $("#agent-grid");
  if (unchanged("agents", state.tasks, state.primary, currentTask)) return;
  if (!state.tasks.length) {
    grid.replaceChildren(el("div", { className: "empty-state" }, "No agents yet, describe a job above or switch the chat box to ", el("b", { textContent: "Agent task" })));
    return;
  }
  grid.replaceChildren(
    ...state.tasks.map((t, i) => {
      const pct = t.status === "done" ? 100 : t.total ? Math.round((t.done / t.total) * 100) : 3;
      const line =
        t.status === "waiting" && t.nextTryAt
          ? `⏸ Every model is out, resumes ${time(t.nextTryAt)}`
          : t.status === "done"
            ? "✓ Finished"
            : t.status === "failed"
              ? `✕ ${plain(t.error || "Stopped")}`
              : t.current
                ? `▸ ${t.current}`
                : "▸ Planning…";
      const card = el(
        "div",
        { className: `agent ${t.status === "running" ? "running" : ""}${t.id === currentTask ? " sel" : ""}` },
        el("div", { className: "agent-top" }, ringProgress(pct, taskBrand(t)), el("div", {}, el("div", { className: "agent-id", textContent: `Agent ${state.tasks.length - i}` }), el("div", { className: "agent-id", textContent: t.total ? `${t.done}/${t.total} steps` : "Planning" })), el("span", { className: `status ${t.status}` }, el("i"), STATUS_TEXT[t.status])),
        el("div", { className: "agent-goal", textContent: t.goal }),
        el("div", { className: "bar" }, el("i", { style: `width:${pct}%` })),
        el("div", { className: "agent-step", textContent: line }),
      );
      return pressable(card, () => {
        currentTask = t.id;
        renderAgentGrid();
        renderTaskDetail();
      });
    }),
  );
}

async function renderTaskDetail() {
  const box = $("#agent-detail");
  const id = currentTask;
  if (!id) return void (drawn.delete("task"), box.replaceChildren());
  let t;
  try {
    t = await api(`/api/tasks/${id}`);
  } catch (e) {
    if (e.offline || id !== currentTask) return;
    currentTask = null;
    drawn.delete("task");
    return box.replaceChildren();
  }
  if (id !== currentTask || unchanged("task", t)) return;
  const sameTask = box.dataset.task === id;
  box.dataset.task = id;
  const scrolls = sameTask ? new Map([...box.querySelectorAll("[data-scroll]")].map((n) => [n.dataset.scroll, n.scrollTop])) : new Map();
  const open = !sameTask ? new Set() : new Set([...box.querySelectorAll("details[open]")].map((d) => d.dataset.key));
  const actions = el("div", { className: "row" });
  const act = (label, action, cls = "ghost-btn") => {
    const b = el("button", { className: cls, textContent: label });
    b.onclick = async () => {
      if (action === "delete" && !confirm("Delete this agent and its results?")) return;
      state = await api(`/api/tasks/${t.id}`, { action });
      if (action === "delete") currentTask = null;
      renderAll();
      renderTaskDetail();
    };
    actions.append(b);
  };
  if (["queued", "running", "waiting"].includes(t.status)) act("Pause", "pause");
  if (["paused", "waiting", "failed"].includes(t.status)) act(t.status === "waiting" ? "Try now" : "Resume", "resume");
  act("Delete", "delete", "ghost-btn danger");

  const firstOpen = t.steps.findIndex((s) => s.status !== "done");
  const timeline = el(
    "ol",
    { className: "timeline" },
    ...t.steps.map((s, i) => {
      const done = !!s.output;
      const now = !done && i === firstOpen && ["running", "queued"].includes(t.status);
      const node = el("div", { className: "tl-node" }, done ? logo(brandOf(s.provider, s.modelId, s.model), 32) : String(i + 1));
      let more = null;
      if (done) {
        more = el("details", {}, el("summary", { textContent: "Show output" }), el("div", { className: "out rich", innerHTML: md(s.output) }));
        more.dataset.key = `s${i}`;
        more.lastChild.dataset.scroll = `s${i}`;
        more.open = open.has(more.dataset.key);
      }
      return el(
        "li",
        { className: `tl${done ? " done" : ""}${now ? " now" : ""}` },
        node,
        el("div", { className: "tl-body" }, el("div", { className: "tl-title", textContent: s.title }), el("div", { className: "tl-meta", textContent: done ? `Done · ${[wrote(s), exactText(s.exact)].filter(Boolean).join(" · ")}` : now ? "Working…" : "Queued" }), more),
      );
    }),
  );

  const result = t.result
    ? (() => {
        const r = el("div", { className: "result rich" });
        r.innerHTML = md(t.result.content);
        r.dataset.scroll = "result";
        return el("div", {}, r, el("div", { className: "result-meta" }, logo(brandOf(t.result.provider, t.result.modelId, t.result.model), 16), `Written by ${[wrote(t.result), exactText(t.result.exact)].filter(Boolean).join(" · ")}`, t.file ? ` · saved to ${t.file}` : ""));
      })()
    : null;
  const log = el("ul", { className: "terminal" }, t.log.length ? null : el("li", { className: "dim", textContent: "No activity yet, waiting for its turn…" }), ...t.log.slice().reverse().slice(0, 60).map((l) => el("li", {}, el("span", { className: "t", textContent: clock(l.at) }), el("span", { textContent: `${plain(l.text)}${l.model ? ` (${l.model})` : ""}` }))));

  const logBox = result ? el("details", { style: "margin-top:12px" }, el("summary", { className: "dim small", textContent: "Activity log" }), log) : null;
  if (logBox) {
    logBox.dataset.key = "log";
    logBox.open = open.has("log");
  }
  box.replaceChildren(
    el(
      "div",
      { className: "glass" },
      el("div", { className: "detail-head" }, el("span", { className: `status ${t.status}`, style: "margin-left:0" }, el("i"), STATUS_TEXT[t.status]), el("h2", { textContent: t.goal }), actions),
      t.status === "waiting" && t.nextTryAt ? el("div", { className: "wait-box" }, "⏸", `No model can answer right now, this agent continues by itself at ${time(t.nextTryAt)}`) : null,
      t.status === "failed" ? el("div", { className: "wait-box" }, "✕", `Stopped: ${plain(t.error)}`) : null,
      el(
        "div",
        { className: "detail-grid" },
        el("div", {}, el("div", { className: "eyebrow", style: "margin-bottom:10px", textContent: "Steps" }), t.steps.length ? timeline : el("div", { className: "routing" }, el("span", { className: "scan" }), "Planning the steps…")),
        el("div", {}, el("div", { className: "eyebrow", style: "margin-bottom:10px", textContent: result ? "Result" : "Activity" }), result || log, logBox),
      ),
      ...(t.files || []).map(fileCard),
      el("div", { className: "dim small", style: "margin-top:12px", textContent: `Started ${when(t.createdAt)}` }),
    ),
  );
  for (const n of box.querySelectorAll("[data-scroll]")) n.scrollTop = scrolls.get(n.dataset.scroll) || 0;
}

// ---------------------------------------------------------------- settings
function renderAccounts() {
  $("#account-list").replaceChildren(
    ...MAIN.map((p) => {
      const a = state.accounts[p];
      const info = ACCOUNT_INFO[p];
      const btn = el("button", { className: a.connected ? "ghost-btn" : "primary-btn", textContent: a.connected ? "Disconnect" : info.connect || "Connect" });
      btn.onclick = () => (a.connected ? disconnect(p) : connect(p));
      return el(
        "div",
        { className: `acct${a.connected ? " on" : ""}` },
        el("div", { className: "acct-top" }, logo(info.brand, 40), el("div", {}, el("div", { className: "acct-name", textContent: a.name }), el("div", { className: "acct-state", textContent: a.connected ? `● Connected${a.email ? ` · ${a.email}` : ""}` : "○ Not connected" }))),
        el("p", { textContent: info.text }),
        btn,
      );
    }),
  );
}

// ---------------------------------------------------------------- "Connect <model>" dialog
// Connect opens the provider's own sign-up page straight away, in a small window. The
// account is made there, with the user's Google account; Stayember never sees a password.
// Providers create their Google link fresh for each sign-in, so Stayember can't open
// Google's page for them: it opens the page with "Continue with Google" on it.
const FREE_MODELS = {
  gemini: {
    brand: "gemini", name: "Gemini", sub: "Google's free models, long memory", site: "Google", connect: "Sign in with Google",
    // Google asks which account to use, then goes on to the key page.
    page: "https://accounts.google.com/AccountChooser?continue=https%3A%2F%2Faistudio.google.com%2Fapikey",
    steps: ["Sign in with your Gmail or other Google account", "Press “Create API key” and copy it"],
    note: "Free, no card needed\nGoogle doesn't let Stayember use a Google AI Pro or Ultra plan yet\nGoogle may use free messages to improve its products, so keep private things out",
  },
  zai: {
    brand: "zhipu", name: "GLM", sub: "GLM 4.7 Flash by Z.ai", site: "Z.ai",
    page: "https://z.ai/manage-apikey/apikey-list",
    steps: ["Press “Continue with Google”", "Create an API key and copy it"],
    note: "Stayember uses only Z.ai's free models, one reply at a time",
  },
  groq: {
    brand: "openai", name: "GPT-OSS", sub: "OpenAI's open model, run by Groq", site: "Groq",
    page: "https://console.groq.com/keys",
    steps: ["Press “Continue with Google”", "Press “Create API Key” and copy it"],
    note: "Free, no card needed, about 100 replies a day per model\nLong chats are shortened to fit",
  },
  openrouter: {
    brand: "openrouter", name: "more free models", title: "More free models", sub: "Gemma, Nemotron and others, through OpenRouter", site: "OpenRouter", approve: true,
    steps: ["Press “Continue with Google”", "Press “Authorize” (no key to copy)"],
    note: "Stayember uses only the models marked free, so you are never charged\nAbout 50 replies a day",
  },
};
let fm = null; // the open dialog: { provider, popup, timer, busy }

function openFreeModel(provider) {
  const m = FREE_MODELS[provider];
  fm = { provider };
  $("#fm-logo").replaceChildren(logo(m.brand, 48));
  $("#fm-title").textContent = `Connect ${m.name}`;
  $("#fm-sub").textContent = m.sub;
  const steps = [...m.steps];
  if (!m.approve) steps.push("Come back here and press “Use the copied key”");
  $("#fm-steps").hidden = false;
  $("#fm-steps").replaceChildren(...steps.map((textContent) => el("li", { textContent })));
  $("#fm-key").value = "";
  $("#fm-key").disabled = false;
  $("#fm-key").hidden = $("#fm-paste").hidden = !!m.approve;
  $("#fm-paste").disabled = false;
  $("#fm-reopen").hidden = false;
  $("#fm-note").textContent = m.note;
  $("#fm-status").replaceChildren();
  $("#fm-dialog").showModal();
  fmOpenPage();
}
const fmSay = (kind, text) => $("#fm-status").replaceChildren(statusLine(kind, text));

async function fmOpenPage() {
  const cur = fm;
  const m = FREE_MODELS[cur.provider];
  const w = 520;
  const h = Math.min(760, screen.availHeight - 40);
  // Beside the dialog, which sits in the middle of the page, so both stay visible.
  const left = Math.max(0, Math.round(screenX + outerWidth / 2 - 200 - w));
  const top = Math.max(0, Math.round(screenY + (outerHeight - h) / 2));
  // Opened during the click, or the browser blocks it. Each window gets its own name, because
  // the browser won't let Stayember move one that is already on the provider's page.
  cur.popup = open("about:blank", `stayember-connect-${Date.now()}`, `popup,width=${w},height=${h},left=${left},top=${top}`);
  $("#fm-reopen").textContent = cur.popup ? "Open the page again" : `Open ${m.site}`;
  if (!cur.popup) return fmSay("bad", `Your browser blocked the window, press “Open ${m.site}” below`);
  $("#fm-status").replaceChildren();
  try {
    cur.popup.opener = null; // the provider's page gets no handle on Stayember
  } catch {}
  if (!m.approve) return void (cur.popup.location.href = m.page);
  try {
    const { url } = await api("/api/connect/openrouter", { popup: true });
    cur.popup.location.href = url;
    fmSay("busy", "Waiting for you to press Authorize…");
    fmWaitApproval(cur);
  } catch (e) {
    cur.popup.close();
    fmSay("bad", e.message);
  }
}

function fmWaitApproval(cur) {
  clearInterval(cur.timer);
  const until = Date.now() + 15 * 60_000;
  cur.timer = setInterval(async () => {
    if (fm !== cur) return clearInterval(cur.timer);
    try {
      const next = await api("/api/state");
      if (fm !== cur) return;
      if (next.accounts[cur.provider].connected) {
        state = next;
        return fmDone(cur);
      }
    } catch {
      return;
    }
    if (Date.now() > until) (clearInterval(cur.timer), fmSay("bad", "That took too long, open the page again to retry"));
  }, 1500);
}

async function fmConnect() {
  const cur = fm;
  const key = $("#fm-key").value.trim();
  if (!key || cur.busy) return;
  cur.busy = true;
  $("#fm-key").disabled = $("#fm-paste").disabled = true;
  fmSay("busy", "Checking that it answers…");
  try {
    state = await api("/api/free/connect", { provider: cur.provider, key });
    fmDone(cur);
  } catch (e) {
    if (fm !== cur) return;
    cur.busy = false;
    $("#fm-key").disabled = $("#fm-paste").disabled = false;
    $("#fm-key").value = "";
    $("#fm-key").focus();
    fmSay("bad", e.message);
  }
}
// Takes the key from the clipboard. The browser asks before the first time; after that,
// coming back to Stayember with a copied key is enough.
async function fmUseCopied(asked) {
  const cur = fm;
  if (!cur || cur.busy || FREE_MODELS[cur.provider].approve) return;
  let text;
  try {
    if (!asked && (await navigator.permissions.query({ name: "clipboard-read" })).state !== "granted") return;
    text = await navigator.clipboard.readText();
  } catch {
    if (asked && fm === cur) (fmSay("bad", "Your browser didn't share what you copied, paste the key in the box instead"), $("#fm-key").focus());
    return;
  }
  if (fm !== cur || cur.busy) return;
  const key = copiedKey(cur.provider, text);
  if (!key) return void (asked && fmSay("bad", `What you copied isn't a ${FREE_MODELS[cur.provider].site} key, copy the whole key and try again`));
  if (!asked && key === cur.tried) return; // it was refused a moment ago
  cur.tried = key;
  $("#fm-key").value = key;
  fmConnect();
}
$("#fm-paste").onclick = () => fmUseCopied(true);
addEventListener("focus", () => fmUseCopied(false));
// Pasting is enough; there is no extra button to press.
$("#fm-key").oninput = (e) => e.inputType === "insertFromPaste" && fmConnect();
$("#fm-key").onkeydown = (e) => e.key === "Enter" && fmConnect();
$("#fm-reopen").onclick = fmOpenPage;
$("#fm-close").onclick = () => $("#fm-dialog").close();
$("#fm-dialog").onclose = () => {
  clearInterval(fm?.timer);
  fm = null;
};

function fmDone(cur) {
  clearInterval(cur.timer);
  const m = FREE_MODELS[cur.provider];
  if (fm === cur) {
    for (const id of ["#fm-steps", "#fm-key", "#fm-paste", "#fm-reopen"]) $(id).hidden = true;
    const main = state.primary?.provider === cur.provider;
    fmSay("ok", `Connected, ${main ? "and it's your main model" : "Stayember switches to it when your main plan runs out"}${m.approve ? "" : `. You can close the ${m.site} window`}`);
    setTimeout(() => fm === cur && $("#fm-dialog").close(), 2600);
  } else notice(`${m.title || m.name} connected`);
  modelCache.clear();
  renderAll();
  if (view === "settings") renderSettings();
  if (!$("#onboard").hidden) onboarding.accountsChanged();
  refreshChain();
}

// The free online model: one Confirm in Stayember turns it on. No account.
function openFreeSetup() {
  const d = $("#free-dialog");
  $("#free-logo").replaceChildren(logo("stayember", 40));
  $("#free-error").hidden = true;
  $("#free-confirm").disabled = false;
  $("#free-confirm").textContent = "Confirm";
  const localDone = freeStatus?.local?.phase === "done" || state.accounts.local?.connected;
  $("#free-local-row").hidden = !!localDone;
  $("#free-local").checked = false;
  $("#free-confirm").onclick = confirmFree;
  d.showModal();
}
$("#free-cancel").onclick = () => $("#free-dialog").close();
async function confirmFree() {
  $("#free-confirm").disabled = true;
  $("#free-confirm").textContent = "Checking it answers…";
  $("#free-error").hidden = true;
  try {
    state = await api("/api/free/online/connect", {});
    const alsoLocal = $("#free-local").checked && !$("#free-local-row").hidden;
    $("#free-dialog").close();
    notice(alsoLocal ? "The free online model is on, and the one for this computer is downloading (see Models)" : "Free backups are on, Stayember switches to them when your main plan runs out");
    if (alsoLocal) startLocalSetup();
    renderAll();
    if (view === "settings") renderSettings();
    if (!$("#onboard").hidden) onboarding.accountsChanged();
    await refreshChain();
  } catch (e) {
    $("#free-error").textContent = plain(e.message);
    $("#free-error").hidden = false;
    $("#free-confirm").disabled = false;
    $("#free-confirm").textContent = "Try again";
    // Offer the model on this computer, which doesn't depend on any service.
    if (!$("#free-local-row").hidden && !$("#free-local").checked) {
      $("#free-local").checked = true;
      $("#free-confirm").textContent = "Add the model on this computer";
      $("#free-confirm").onclick = async () => {
        $("#free-dialog").close();
        startLocalSetup();
        notice("The free model for this computer is downloading (see Models)");
      };
    }
  }
}

async function connect(provider) {
  if (provider === "claude-code") return openOnboarding({ step: 2, show: "claude-code" });
  if (FREE_MODELS[provider]) return openFreeModel(provider);
  if (provider === "openai") {
    try {
      sessionStorage.setItem("stayember.ob", $("#onboard").hidden ? "" : "open");
      const { url } = await api("/api/connect/openai", {});
      location.href = url; // OpenAI's sign-in page, then back to /auth/callback
    } catch (e) {
      notice(e.message, true);
    }
    return;
  }
  const d = $("#connect-dialog");
  $("#connect-logo").replaceChildren(logo(ACCOUNT_INFO[provider].brand, 40));
  $("#connect-title").textContent = KEY_HELP[provider].title;
  $("#connect-help").innerHTML = KEY_HELP[provider].help;
  $("#connect-key").value = "";
  $("#connect-error").hidden = true;
  d.dataset.provider = provider;
  d.showModal();
}

async function disconnect(provider) {
  if (!confirm(`Disconnect ${state.accounts[provider].name}? Its saved key or sign-in will be removed from this computer`)) return;
  state = await api("/api/disconnect", { provider });
  afterAccountChange();
}

function afterAccountChange() {
  modelCache.clear();
  renderAll();
  renderSettings();
  refreshChain();
}

$("#connect-cancel").onclick = () => $("#connect-dialog").close();
$("#connect-form").onsubmit = async (e) => {
  e.preventDefault();
  const d = $("#connect-dialog");
  const save = $("#connect-save");
  save.disabled = true;
  save.textContent = "Checking…";
  $("#connect-error").hidden = true;
  try {
    state = await api("/api/connect/key", { provider: d.dataset.provider, key: $("#connect-key").value });
    d.close();
    afterAccountChange();
    if (!$("#onboard").hidden) onboarding.accountsChanged();
  } catch (err) {
    $("#connect-error").textContent = plain(err.message);
    $("#connect-error").hidden = false;
  } finally {
    save.disabled = false;
    save.textContent = "Connect";
  }
};

async function renderPrimary() {
  const provSel = $("#primary-provider");
  const modelSel = $("#primary-model");
  const connected = connectedAll();
  if (!connected.length) {
    provSel.replaceChildren(el("option", { textContent: "Connect an account first" }));
    provSel.disabled = true;
    modelSel.hidden = true;
    $("#primary-logo").replaceChildren();
    return;
  }
  provSel.disabled = false;
  modelSel.hidden = false;
  const provider = state.primary?.provider || connected[0];
  $("#primary-logo").replaceChildren(logo(brandOf(provider, state.primary?.model), 32));
  provSel.replaceChildren(...connected.map((p) => el("option", { value: p, textContent: state.accounts[p].name, selected: p === provider })));
  modelSel.replaceChildren(el("option", { textContent: "Loading models…" }));
  try {
    const models = await modelsFor(provider);
    modelSel.replaceChildren(...models.map((m) => {
      const o = el("option", { value: m.id, textContent: modelText(m), selected: state.primary?.model === m.id });
      o.dataset.name = m.name;
      return o;
    }));
    if (state.primary?.model == null && models[0]) {
      state = await api("/api/primary", { provider, model: models[0].id, name: models[0].name });
      renderAll();
    }
  } catch (e) {
    modelSel.replaceChildren(el("option", { textContent: "Couldn't load models" }));
    notice(e.message, true);
  }
}

$("#primary-provider").onchange = async (e) => {
  state = await api("/api/primary", { provider: e.target.value });
  await renderPrimary();
  renderAll();
  refreshChain();
};
$("#primary-model").onchange = async (e) => {
  const opt = e.target.selectedOptions[0];
  state = await api("/api/primary", { provider: $("#primary-provider").value, model: opt.value, name: opt.dataset.name || opt.textContent });
  $("#primary-logo").replaceChildren(logo(brandOf(state.primary.provider, state.primary.model), 32));
  renderAll();
  refreshChain();
};

let addBackup = false; // one more row was asked for
async function renderBackups() {
  const list = $("#backup-list");
  $("#retry-min").textContent = state.settings.retryMainMinutes;
  const options = [{ value: "", label: "Automatic (the best free models you have connected)" }];
  if (state.accounts.local.connected && freeStatus?.local?.model) options.push({ value: `local|${freeStatus.local.model}`, label: `${freeStatus.local.model} (on this computer)`, name: freeStatus.local.model });
  for (const p of ["zai", "groq", "online"]) {
    if (!state.accounts[p].connected) continue;
    try {
      for (const m of await modelsFor(p)) options.push({ value: `${p}|${m.id}`, label: `${m.name} (free)`, name: m.name });
    } catch {}
  }
  if (state.accounts.openrouter.connected) {
    try {
      for (const m of await modelsFor("openrouter")) options.push({ value: `openrouter|${m.id}`, label: `${m.name} (free${m.down ? ", often fails right now" : ""})`, name: m.name });
    } catch (e) {
      notice(`Couldn't load free models: ${e.message}`, true);
    }
  }
  for (const p of connectedMain()) {
    // Google counts usage for each Gemini model, so another one can take over from the main one.
    const main = p === state.primary?.provider;
    if (main && p !== "gemini") continue;
    try {
      for (const m of (await modelsFor(p)).filter((m) => !main || m.id !== state.primary.model)) options.push({ value: `${p}|${m.id}`, label: m.name.startsWith(state.accounts[p].name) ? modelText(m) : `${state.accounts[p].name} · ${modelText(m)}`, name: m.name });
    } catch {}
  }
  // A saved backup whose model list couldn't be loaded stays chosen instead of turning into "Automatic".
  for (const b of state.backups) {
    const value = `${b.provider}|${b.model}`;
    if (!options.some((o) => o.value === value)) options.push({ value, label: b.name || b.model, name: b.name });
  }
  const rows = [];
  const selects = [];
  const most = state.maxModels - 1;
  const count = Math.min(most, Math.max(1, state.backups.length + (addBackup ? 1 : 0)));
  addBackup = false;
  for (let i = 0; i < count; i++) {
    const cur = state.backups[i] ? `${state.backups[i].provider}|${state.backups[i].model}` : "";
    const sel = el("select", { ariaLabel: `Backup ${i + 1}` }, ...options.map((o) => el("option", { value: o.value, textContent: i && !o.value ? "None" : o.label, selected: o.value === cur })));
    const slot = el("span", { className: "logo-slot" });
    const paintLogo = () => {
      const [prov, ...rest] = sel.value.split("|");
      slot.replaceChildren(logo(sel.value ? brandOf(prov, rest.join("|")) : "stayember", 32));
    };
    paintLogo();
    sel.onchange = async () => {
      paintLogo();
      // Automatic is for all backups together.
      if (i === 0 && !sel.value) for (const s of selects) s.value = "";
      await saveBackups();
      await renderBackups();
      list.querySelectorAll("select")[Math.min(i, state.backups.length)]?.focus();
    };
    selects.push(sel);
    rows.push(el("div", { className: "backup-row" }, el("span", { className: "num", textContent: `Backup ${i + 1}` }), slot, sel));
  }
  if (state.backups.length && count <= state.backups.length && count < most) {
    const add = el("button", { type: "button", className: "ghost-btn", textContent: "Add another backup" });
    add.onclick = async () => {
      addBackup = true;
      await renderBackups();
      [...list.querySelectorAll("select")].at(-1)?.focus();
    };
    rows.push(add);
  }
  list.replaceChildren(...rows);
  async function saveBackups() {
    const backups = selects
      .map((s) => s.value)
      .filter(Boolean)
      .map((v) => {
        const [provider, ...rest] = v.split("|");
        const o = options.find((x) => x.value === v);
        return { provider, model: rest.join("|"), name: o?.name };
      });
    state = await api("/api/backups", { backups });
    refreshChain();
  }
}

function renderActivity() {
  const items = state.activity.length ? state.activity : [{ at: Date.now(), type: "", text: "No switches yet" }];
  $("#activity").replaceChildren(...items.map((a) => el("li", { className: a.type }, el("span", { className: "t", textContent: when(a.at) }), el("span", { textContent: plain(a.text) }))));
}

async function renderSettings() {
  await loadFreeStatus();
  $("#free-settings").replaceChildren(freeBackupsBox());
  renderAccounts();
  $("#proxy-url").textContent = state.proxy.baseUrl;
  $("#proxy-key").textContent = state.proxy.key;
  renderActivity();
  await renderPrimary();
  await renderBackups();
}
for (const b of document.querySelectorAll(".copy")) {
  b.onclick = () => copyText(b, $(`#${b.dataset.copy}`).textContent, "Copy", "Copied");
}

function statusLine(kind, text, extra) {
  const icon = kind === "busy" ? el("span", { className: "spinner" }) : el("span", { className: kind === "ok" ? "ok" : "bad", textContent: kind === "ok" ? "✓" : "!" });
  return el("div", { className: "line" }, icon, el("div", {}, el("span", { className: kind === "ok" ? "ok" : kind === "bad" ? "bad" : "", textContent: plain(text) }), extra || null));
}

// ---------------------------------------------------------------- Stayember's own free backups
let freeStatus = null;
let freePoll = null;
async function loadFreeStatus() {
  try {
    freeStatus = await api("/api/free/status");
  } catch {}
  return freeStatus;
}
function freeBackupsBox() {
  const box = el("div", { className: "free-box" });
  const paint = () => {
    const accounts = Object.entries(FREE_MODELS).map(([p, m]) => {
      const on = state.accounts[p].connected;
      const btn = el("button", { type: "button", className: on ? "ghost-btn" : "primary-btn", textContent: on ? "Disconnect" : m.connect || "Connect" });
      btn.onclick = () => (on ? disconnect(p) : openFreeModel(p));
      const title = m.title || m.name;
      return el(
        "div",
        { className: `free-row${on ? " on" : ""}` },
        logo(m.brand, 32),
        el("div", { className: "g" }, el("b", { textContent: title }), el("span", { className: `small ${on ? "ok" : "dim"}`, textContent: on ? "✓ Connected" : m.sub })),
        btn,
      );
    });
    const st = freeStatus?.local || { phase: "idle" };
    const busy = ["checking", "installing", "starting", "downloading"].includes(st.phase);
    const on = state.accounts.online?.connected;
    const onBtn = el("button", { type: "button", className: "primary-btn", textContent: "Turn on" });
    onBtn.onclick = openFreeSetup;
    const online = el(
      "div",
      { className: "free-row" },
      logo("stayember", 24),
      el(
        "div",
        { className: "g" },
        el("b", { textContent: "Free online model (GPT-6 Luna)" }),
        el("span", { className: "dim small", textContent: on ? "On, about 100 replies a day on this internet connection, one every 45 seconds" : "No account or sign-up needed, about 100 replies a day on this internet connection, one every 45 seconds" }),
      ),
      on ? el("span", { className: "ok small mono", textContent: "✓ On" }) : onBtn,
    );
    const action =
      st.phase === "done"
        ? el("span", { className: "ok small mono", textContent: "✓ Ready" })
        : busy
          ? el("span", { className: "spinner" })
          : (() => {
              const b = el("button", { type: "button", className: "primary-btn", textContent: st.phase === "error" ? "Try again" : "Set up" });
              b.onclick = startLocalSetup;
              return b;
            })();
    const sub =
      st.phase === "done"
        ? plain(st.message) || "Unlimited and private"
        : busy || st.phase === "error"
          ? plain(st.message)
          : "Unlimited, private and works offline, after one download of about 2 GB that Stayember installs for you";
    const local = el(
      "div",
      { className: "free-row" },
      logo(st.model ? brandOf("local", st.model) : "qwen", 32),
      el("div", { className: "g" }, el("b", { textContent: "Free model on this computer" }), el("span", { className: `small ${st.phase === "error" ? "bad" : "dim"}`, textContent: sub }), st.phase === "downloading" ? el("div", { className: "bar", style: "margin-top:6px" }, el("i", { style: `width:${st.pct || 0}%` })) : null),
      action,
    );
    box.replaceChildren(el("div", { className: "free-grid" }, ...accounts), online, local);
  };
  box._paint = paint;
  paint();
  return box;
}
async function startLocalSetup() {
  await api("/api/free/local/setup", {});
  pollFree();
}
function pollFree() {
  clearInterval(freePoll);
  const tick = async () => {
    await loadFreeStatus();
    for (const b of document.querySelectorAll(".free-box")) b._paint?.();
    const ph = freeStatus?.local?.phase;
    if (!["checking", "installing", "starting", "downloading"].includes(ph)) {
      clearInterval(freePoll);
      if (ph === "done") {
        state = await api("/api/state");
        refreshChain();
        renderAll();
      }
    }
    if (!$("#onboard").hidden) onboarding.accountsChanged(ph === "done");
  };
  tick();
  freePoll = setInterval(tick, 1500);
}

// Claude: check Claude Code, install it if missing, open Claude's own sign-in, then connect.
async function setupClaude(status, btn) {
  btn.disabled = true;
  const say = (kind, text, extra) => status.replaceChildren(statusLine(kind, text, extra));
  try {
    for (let round = 0; round < 3; round++) {
      say("busy", "Checking this computer…");
      try {
        state = await api("/api/connect/claude-code", {});
        say("ok", "Connected to your Claude plan");
        afterAccountChange();
        onboarding.accountsChanged();
        return;
      } catch (e) {
        if (e.step === "install") {
          const go = el("button", { type: "button", className: "primary-btn", textContent: "Install it for me (about a minute)" });
          say("bad", "Claude needs Anthropic's free Claude Code helper on this computer", go);
          btn.hidden = true;
          await new Promise((r) => (go.onclick = r));
          say("busy", "Installing Claude Code from Anthropic, about a minute…");
          await api("/api/connect/claude-code/install", {});
          continue;
        }
        if (e.step === "login") {
          say("busy", "Opening Claude's sign-in page…");
          const { url } = await api("/api/connect/claude-code/login", {});
          const link = url ? el("div", {}, "Didn't open? ", el("a", { href: url, target: "_blank", rel: "noopener", textContent: "Open the Claude sign-in page" })) : null;
          say("busy", "Sign in with your Claude account in the tab that opened, then come back here", link);
          const until = Date.now() + 10 * 60_000;
          while (Date.now() < until) {
            await new Promise((r) => setTimeout(r, 3000));
            try {
              state = await api("/api/connect/claude-code", {});
              say("ok", "Connected to your Claude plan");
              afterAccountChange();
              onboarding.accountsChanged();
              return;
            } catch (err) {
              if (err.step !== "login") throw err;
            }
          }
          throw new Error("Sign-in timed out, press Try again");
        }
        throw e;
      }
    }
    throw new Error("Couldn't finish setting up Claude, try again");
  } catch (e) {
    say("bad", e.message);
    btn.hidden = false;
    btn.disabled = false;
    btn.textContent = "Try again";
  }
}

// The setup guide lives in onboarding.js and borrows the connect dialogs above.
const onboarding = createOnboarding({
  $, el, logo, brandOf, api, statusLine, notice, connect, plain, setupClaude, openFreeSetup, startLocalSetup,
  getState: () => state,
  setState: (next) => (state = next),
  localStatus: () => freeStatus?.local || { phase: "idle" },
  importChats: () => $("#import-input").click(),
  done: () => {
    modelCache.clear();
    show("chat");
    refreshChain();
  },
});
const openOnboarding = (opts) => onboarding.open(opts);
$("#open-setup").onclick = () => openOnboarding();

// ---------------------------------------------------------------- wiring
function renderAll() {
  renderTop();
  renderModelChip();
  renderEffortChip();
  renderPanel();
  if (view === "chat") renderConvos();
  if (view === "agents") renderAgentGrid();
}

function show(v, first = false) {
  view = v;
  showChats(false);
  $("#app").dataset.view = v;
  history.replaceState(null, "", `/#${v}`);
  for (const b of document.querySelectorAll(".rail-btn[data-view]")) b.classList.toggle("active", b.dataset.view === v);
  for (const s of document.querySelectorAll(".view")) s.hidden = s.id !== `view-${v}`;
  renderAll();
  if (v === "settings") renderSettings();
  if (v === "agents") {
    if (!currentTask && state.tasks[0]) currentTask = (state.tasks.find((t) => t.status === "running") || state.tasks[0]).id;
    renderAgentGrid();
    renderTaskDetail();
  }
  if (v === "chat") {
    if (currentConvo) openConversation(currentConvo).catch(newChat);
    else if (first && state.conversations[0]) openConversation(state.conversations[0].id).catch(newChat);
    else if (!$("#messages .hero")) newChat();
  }
}
for (const b of document.querySelectorAll(".rail-btn[data-view]")) b.onclick = () => show(b.dataset.view);
addEventListener("hashchange", () => {
  const h = location.hash.slice(1);
  if (h === "setup") return openOnboarding();
  if (TITLES[h] && h !== view) show(h);
});

// In a narrow window the chat list opens over the chat, from the button in the top bar.
function showChats(on) {
  $("#app").classList.toggle("show-chats", on);
  $("#chats-btn").setAttribute("aria-expanded", String(on));
}
$("#chats-btn").onclick = (e) => {
  e.stopPropagation();
  showChats(!$("#app").classList.contains("show-chats"));
};
$("#chat-col").addEventListener("click", () => showChats(false));

const wide = () => innerWidth > 1100;
$("#toggle-panel").onclick = () => {
  if (wide()) {
    const hidden = $("#app").classList.toggle("no-panel");
    localStorage.setItem("stayember.panel", hidden ? "off" : "on");
  } else $("#app").classList.toggle("show-panel");
};
if (localStorage.getItem("stayember.panel") === "off") $("#app").classList.add("no-panel");

async function refreshChain() {
  try {
    ({ chain, autoBackups } = await api("/api/chain"));
  } catch {
    // Keep showing the last known order.
  }
  renderTop();
  renderChain();
  renderEffortChip();
  renderTelemetry();
}

async function refresh() {
  state = await api("/api/state");
  renderAll();
  if (view === "settings") renderActivity();
}

// Live updates: agents keep running on the server whether this page is open or not.
let lost = false;
setInterval(async () => {
  if (document.hidden || sending || !state) return;
  try {
    await refresh();
    if (lost) {
      lost = false;
      notice("Stayember is running again");
    }
    await refreshChain();
    if (view === "agents" && currentTask) renderTaskDetail();
  } catch (e) {
    if (e.offline && !lost) {
      lost = true;
      notice("Stayember stopped running on this computer, start it again to carry on", true);
    }
  }
}, 3000);
// Countdown rings tick every second.
setInterval(() => !document.hidden && chain.some((n) => n.coolingUntil) && renderChain(), 1000);

(async function init() {
  state = await api("/api/state");
  await loadFreeStatus();
  if (["checking", "installing", "starting", "downloading"].includes(freeStatus?.local?.phase)) pollFree();
  const params = new URLSearchParams(location.search);
  if (params.get("connected") === "openai") notice("ChatGPT is connected");
  if (params.get("connected") === "openrouter") notice("Free models are connected, Stayember uses them when your main plan runs out");
  if (params.get("signin_error")) notice(params.get("signin_error"), true);
  if (params.size) history.replaceState(null, "", "/");
  await refreshChain();
  const fromHash = location.hash.slice(1);
  show(TITLES[fromHash] ? fromHash : "chat", true);
  const ob = sessionStorage.getItem("stayember.ob");
  if (ob === "open") openOnboarding({ resume: true });
  else if (fromHash === "setup" || (!connectedAll().length && !state.onboarded && ob !== "closed")) openOnboarding();
  setMode("chat");
  autosize();
})();
