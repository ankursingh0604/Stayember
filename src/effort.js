// How hard a model thinks before it answers. Every service has its own levels, and they
// differ from model to model, so only levels a model really takes are offered.
// "off" answers without thinking first. Models that can only think or not have off and on.
export const LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
export const SWITCH = ["off", "on"];
export const isLevel = (level) => level === "on" || LEVELS.includes(level);

// Keeps the levels Stayember knows, lowest first. Services call "off" none, and may list
// others (ChatGPT's own list has "ultra", which its API refuses).
export const cleanLevels = (list) => LEVELS.filter((l) => (list || []).includes(l === "off" ? "none" : l));
// Back to the service's own word.
export const asSent = (level) => (level === "off" ? "none" : level);

const upTo = (from, to) => LEVELS.slice(LEVELS.indexOf(from), LEVELS.indexOf(to) + 1);

// For services that don't report the levels themselves. Checked in December 2026:
//   Gemini  https://aistudio.google.com/docs/thinking
//   Groq    https://console.groq.com/docs/reasoning
//   ChatGPT https://developers.openai.com/api/docs/guides/reasoning (only used when the
//           account's own model list can't be loaded)
//   GLM     https://docs.z.ai/guides/llm/glm-4.5 (thinking on or off, no levels)
//   Gemma   takes only Gemini's "minimal" (no thinking) and "high"
// The models Stayember sets up on this computer and the free online model have neither.
const KNOWN = {
  gemini: [
    [/^gemini-4-(hydrogen|neon)/, upTo("low", "xhigh")],
    [/^gemini-4-(carbon|argon)/, upTo("low", "high")],
    [/^gemini-3\.[78]-flash(?!-lite)/, upTo("low", "high")],
    [/^gemini-3\.[56]-flash/, upTo("minimal", "high")],
    [/^gemini-3\.1-flash-lite/, upTo("minimal", "high")],
    [/^gemini-3\.1-pro/, upTo("low", "high")],
    [/^gemini-3-flash/, upTo("minimal", "high")],
    [/^gemini-3-pro/, ["low", "high"]],
    [/^gemini-2\.5-flash/, ["off", ...upTo("low", "high")]],
    [/^gemini-2\.5-pro/, upTo("low", "high")],
    [/^gemma-4/, SWITCH],
  ],
  groq: [
    [/^openai\/gpt-oss-/, upTo("low", "high")],
    [/^qwen\/qwen3\.8-/, ["off", ...upTo("low", "high")]],
  ],
  zai: [[/^glm-4\.[5-7]/, SWITCH]],
  openai: [
    [/^gpt-6/, upTo("low", "max")],
    [/^gpt-5\.[245]/, upTo("low", "xhigh")],
  ],
};

export function knownLevels(provider, model) {
  return KNOWN[provider]?.find(([re]) => re.test(model || ""))?.[1] || [];
}

// The chosen level on this model: itself, or the closest lower one the model has.
export function fitLevel(level, levels) {
  if (!isLevel(level) || !levels?.length) return "";
  if (levels.includes(level)) return level;
  if (levels.includes("on")) return "on"; // any level means thinking
  if (level === "on") return "";
  const thinking = levels.filter((l) => l !== "off");
  return thinking.filter((l) => LEVELS.indexOf(l) <= LEVELS.indexOf(level)).at(-1) || thinking[0] || "";
}

// A service may drop a level without notice. The reply then goes ahead without one.
export const refusesEffort = (status, message) => status === 400 && /effort|thinking|reasoning/i.test(message || "");
