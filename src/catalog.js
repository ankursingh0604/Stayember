// Every model Stayember can offer, for the setup guide: free ones first, then the better
// ones that run on the user's own plan or API key. Names and free tiers were checked in
// December 2026.
//
// Stayember is free and sells nothing. `needs` says what a better model runs on: "plan" is
// the user's own ChatGPT or Claude plan, "key" their own API key, which the service bills.
import os from "node:os";
import { FREE } from "./providers/free.js";
import { pickModel } from "./providers/local.js";
import { canTakeOver } from "./providers/openrouter.js";
import { MODEL as ONLINE_MODEL, MODEL_NAME as ONLINE_NAME } from "./providers/online.js";

const NEEDS = { "claude-code": "plan", openai: "plan", gemini: "key", anthropic: "key" };
const BETTER = [
  { provider: "claude-code", model: "opus", name: "Claude Opus", about: "Hard problems, long work and code" },
  { provider: "claude-code", model: "sonnet", name: "Claude Sonnet", about: "Strong all-rounder, faster than Opus" },
  { provider: "claude-code", model: "haiku", name: "Claude Haiku", about: "Quick answers, light on your plan" },
  { provider: "openai", model: "gpt-6.3-astra", name: "GPT-6.3 Astra", about: "OpenAI's strongest for hard work" },
  { provider: "openai", model: "gpt-6.2-sol", name: "GPT-6.2 Sol", about: "Everyday ChatGPT model" },
  { provider: "gemini", model: "gemini-4-carbon", name: "Gemini 4 Carbon", about: "Google's strongest for reasoning" },
  { provider: "gemini", model: "gemini-4-neon", name: "Gemini 4 Neon", about: "Close to the top, and faster" },
];

const FREE_ABOUT = {
  "gemini-4-hydrogen": "Best free all-rounder, reads long files",
  "gemini-3.8-flash": "Fast, reads long files and pictures",
  "gemini-3.5-flash-lite": "Quickest Gemini, for short questions",
  "glm-4.7-flash": "Good writer and coder, one reply at a time",
  "glm-4.5-flash": "Older GLM, a handy spare",
  "openai/gpt-oss-120b": "Very fast, about 100 replies a day",
  "qwen/qwen3.8-27b": "Very fast, about 100 replies a day",
};

// "2027-01-07" -> "free until Jan 7"
function freeUntil(day) {
  const t = Date.parse(day || "");
  return t ? `free until ${new Date(t).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" })}` : "";
}
const memory = (n) => (n >= 1_000_000 ? "very long memory" : n >= 200_000 ? "long memory" : "");
const within = (promise, ms) => {
  let timer;
  const late = new Promise((_, reject) => (timer = setTimeout(() => reject(new Error("timeout")), ms)));
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
};

export async function buildCatalog({ state, providers, account, totalmem = os.totalmem, waitMs = 7000 }) {
  const acct = state.accounts;
  const missing = []; // providers whose list couldn't be loaded
  const models = [];
  const add = (m) => {
    if (!models.some((x) => x.provider === m.provider && x.model === m.model)) models.push({ ...m, ...(m.tier === "own" ? { needs: NEEDS[m.provider] } : {}), connected: !!acct[m.provider] });
  };

  // Free, on the user's own free accounts. After connecting, only the models that key can use.
  for (const provider of Object.keys(FREE)) {
    const list = acct[provider]?.models || FREE[provider].models;
    for (const m of list) add({ provider, model: m.id, name: m.name, about: FREE_ABOUT[m.id] || "Free", tier: "free" });
  }
  try {
    for (const m of await within(providers.openrouter.listFreeModels(), waitMs)) {
      if (!canTakeOver(m)) continue;
      const about = [m.down ? "Often fails right now" : "Free through OpenRouter", memory(m.context), m.vision && "sees pictures", freeUntil(m.until)].filter(Boolean).join(", ");
      add({ provider: "openrouter", model: m.id, name: m.name.replace(/^[^:]+:\s*/, ""), about, tier: "free" });
    }
  } catch {
    missing.push("openrouter");
  }
  const local = acct.local?.model ? { id: acct.local.model, name: acct.local.name } : pickModel(totalmem() / 2 ** 30);
  add({ provider: "local", model: local.id, name: local.name, about: "On this computer: private, unlimited, works offline", tier: "free" });
  add({ provider: "online", model: acct.online?.model || ONLINE_MODEL, name: acct.online?.name || ONLINE_NAME, about: "No account at all, but often busy or down", tier: "free" });

  // On the user's own plan or key. A connected ChatGPT account reports its own list, which replaces ours.
  let chatgpt = null;
  if (acct.openai) {
    try {
      chatgpt = await within(account("openai").then((a) => providers.openai.listModels(a)), waitMs);
    } catch {
      missing.push("openai");
    }
  }
  if (chatgpt?.length) for (const m of chatgpt) add({ provider: "openai", model: m.id, name: m.name, about: "In your ChatGPT plan", tier: "own" });
  for (const m of BETTER) if (!(m.provider === "openai" && chatgpt?.length)) add({ ...m, tier: "own" });

  // Whatever is in use now is always on the list, so reopening the guide can't lose it.
  for (const m of [state.primary, ...(state.backups || [])]) {
    if (!m || !acct[m.provider] || m.model == null) continue;
    add({ provider: m.provider, model: m.model, name: m.provider === "claude-code" && !m.model ? "Claude (default)" : m.name || m.model, about: "In use now", tier: "own" });
  }
  return { models, missing };
}
