// How much of a plan or free allowance is used, for the screen. Only what a service itself
// reports is kept, and nothing is worked out from past use:
//   Claude plan  Claude Code reports the share used and the reset time with each reply
//   OpenRouter   its key page has today's free requests, counted per account
//   Groq         sends the day's requests left for the model with each reply
// ChatGPT, Gemini, GLM and the Claude API report nothing of the kind, so they show nothing.
const DAY = 86_400_000;

// Claude Code's names for the limits of a plan. Others are left out until they are known.
const CLAUDE_WINDOWS = { five_hour: "5-hour limit", seven_day: "Weekly limit", seven_day_opus: "Weekly Opus limit", seven_day_sonnet: "Weekly Sonnet limit" };

const isNumber = (n) => typeof n === "number" && Number.isFinite(n);
const count = (v) => (/^\d+$/.test(String(v ?? "").trim()) ? Number(v) : null);

// rate_limit_info from Claude Code -> [{ id, used, resetsAt }], or null when it has no figures.
// Shares come as a fraction, so 0.82 is 82%.
export function claudeUsage(info) {
  const from = info?.unifiedWindows || (info?.rateLimitType ? { [info.rateLimitType]: info } : {}); // older versions report only a limit that is close
  const windows = [];
  for (const id of Object.keys(CLAUDE_WINDOWS)) {
    const w = from[id];
    if (!isNumber(w?.utilization) || w.utilization < 0 || !isNumber(w.resetsAt)) continue;
    // 100% only when it is really all used.
    const used = w.utilization >= 1 ? 100 : Math.min(99, Math.round(w.utilization * 100));
    windows.push({ id, used, resetsAt: w.resetsAt * 1000 });
  }
  return windows.length ? { windows } : null;
}

// OpenRouter's count starts again at midnight UTC.
export const nextUtcDay = (now) => (Math.floor(now / DAY) + 1) * DAY;
export function openrouterUsage(key, now) {
  const free = key?.free_model_daily_requests;
  if (!Number.isInteger(free?.remaining) || !Number.isInteger(free.limit) || free.limit <= 0) return null;
  return { left: Math.min(free.limit, Math.max(0, free.remaining)), limit: free.limit, resetsAt: nextUtcDay(now) };
}

// "2m59.56s", "7.66s", "1h2m3s" or "120ms" -> milliseconds
export function duration(text) {
  const m = /^(?:(\d+)d)?(?:(\d+)h)?(?:(\d+)m(?!s))?(?:([\d.]+)s)?(?:([\d.]+)ms)?$/.exec(String(text || "").trim());
  if (!m || !m[0]) return null;
  const [d, h, min, s, ms] = m.slice(1).map((x) => Number(x || 0));
  const total = d * DAY + h * 3_600_000 + min * 60_000 + s * 1000 + ms;
  return Number.isFinite(total) ? total : null;
}

// Groq's "requests" headers count the day, its "tokens" ones the minute. Requests come back one
// by one, and the reset is when all are back, so it says how long the figure can hold true.
export function groqUsage(headers, now = Date.now()) {
  const left = count(headers?.get?.("x-ratelimit-remaining-requests"));
  const limit = count(headers?.get?.("x-ratelimit-limit-requests"));
  if (left === null || !limit || left > limit) return null;
  return { left, limit, until: now + Math.min(DAY, duration(headers.get("x-ratelimit-reset-requests")) ?? DAY) };
}

// Where a report is kept. Groq counts each model by itself, the others the whole account.
export const usageKey = (t) => (t.provider === "groq" ? `groq:${t.model}` : t.provider);

// What the screen shows for a model: { at, items: [{ name, used, resetsAt } | { name, left, limit, resetsAt? }] }.
// Figures from before a reset, or from an account that was replaced, are left out.
export function usageView(state, t, now) {
  const u = state.usage?.[usageKey(t)];
  const acct = state.accounts[t.provider];
  if (!u || !acct || u.at < (acct.connectedAt || 0)) return null;
  let items = [];
  if (u.windows) {
    // A limit for one model says nothing about the others.
    const about = (id) => !/_(opus|sonnet)$/.test(id) || !t.model || id.endsWith(`_${t.model}`);
    items = u.windows.filter((w) => w.resetsAt > now && about(w.id)).map((w) => ({ name: CLAUDE_WINDOWS[w.id], used: w.used, resetsAt: w.resetsAt }));
  } else if (t.provider === "openrouter" && u.resetsAt > now) items = [{ name: "free requests", left: u.left, limit: u.limit, resetsAt: u.resetsAt }];
  else if (t.provider === "groq" && u.until > now) items = [{ name: "daily requests", left: u.left, limit: u.limit }];
  return items.length ? { at: u.at, items } : null;
}
