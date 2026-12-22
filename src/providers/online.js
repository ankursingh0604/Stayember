// "Free online model": Pollinations' free text API (GPT-6 Luna). No account and no key.
// Limits (per internet connection, set by Pollinations): one reply at a time, at least
// 45 seconds apart, about 100 replies a day, prompts up to 16,000 characters,
// replies up to about 1,500 tokens. Past the limit it answers 402 with Retry-After,
// which Stayember treats as "out of usage until then".
import { streamChatCompletions } from "./chatcompletions.js";
import { ProviderError } from "../errors.js";

const URL_CHAT = "https://text.pollinations.ai/openai";
export const MODEL = "openai";
export const MODEL_NAME = "GPT-6 Luna";
export const MAX_PROMPT = 15_000; // leave room under the 16,000-character cap
const GAP_MS = 45_000;

export const supportsTools = true;

// Fits the conversation under the prompt cap: drops the oldest turns first, then
// shortens the middle of the longest remaining message, and says so in the text.
export function fitPrompt(messages, max = MAX_PROMPT) {
  const size = (list) => list.reduce((n, m) => n + (m.content?.length || 0) + JSON.stringify(m.tool_calls || "").length, 0);
  let list = messages.map((m) => ({ ...m }));
  const system = list.filter((m) => m.role === "system");
  let rest = list.filter((m) => m.role !== "system");
  while (rest.length > 1 && size([...system, ...rest]) > max) rest.shift();
  while (rest.length > 1 && rest[0].role !== "user") rest.shift();
  list = [...system, ...rest];
  let over = size(list) - max;
  if (over > 0) {
    const longest = list.reduce((a, m) => ((m.content?.length || 0) > (a.content?.length || 0) ? m : a));
    const c = longest.content;
    const note = "\n\n[... part of this text was left out to fit the free model ...]\n\n";
    const keep = Math.max(0, c.length - over - note.length);
    const head = Math.floor(keep * 0.4);
    longest.content = c.slice(0, head) + note + c.slice(c.length - (keep - head));
  }
  return list;
}

// One request at a time from this computer, spaced by the free-tier gap.
let queue = Promise.resolve();
let lastStart = 0;
function takeTurn({ now = Date.now, wait = (ms) => new Promise((r) => setTimeout(r, ms)), gap = GAP_MS } = {}) {
  const turn = queue.then(async () => {
    const left = lastStart + gap - now();
    if (left > 0) await wait(left);
    lastStart = now();
  });
  queue = turn.catch(() => {});
  return turn;
}
export function _resetTurns() {
  queue = Promise.resolve();
  lastStart = 0;
}

export async function* stream(_account, req, { fetchImpl = fetch, signal, turn = {} } = {}) {
  await takeTurn(turn);
  try {
    yield* streamChatCompletions(
      { url: URL_CHAT, provider: "online", ...req, model: MODEL, messages: fitPrompt(req.messages) },
      { fetchImpl, signal },
    );
  } catch (e) {
    // A fault on the service's side (seen in Dec 2026: "Invalid model or alias" for every
    // new question) isn't the user's request being wrong: try again later.
    if (e.status === 400 && /invalid model/i.test(e.message)) {
      throw new ProviderError("transient", "The free online model has a fault on its side right now.", { provider: "online", status: 400 });
    }
    throw e;
  }
}

// Asks one tiny real question when the user turns it on, so "on" means it answers.
// The question is unique each time because the service caches repeated questions.
export async function check({ fetchImpl = fetch, turn = {} } = {}) {
  const nonce = Math.random().toString(36).slice(2, 8);
  let text = "";
  try {
    for await (const ev of stream({}, { messages: [{ role: "user", content: `Reply with just the word OK. (check ${nonce})` }] }, { fetchImpl, turn, signal: AbortSignal.timeout(60_000) })) {
      if (ev.type === "text") text += ev.text;
    }
  } catch (e) {
    if (e.kind === "limit") return { model: MODEL, name: MODEL_NAME }; // working, just busy this minute
    if (e.kind === "transient") throw new ProviderError("transient", "The free online model isn't working right now (a fault on its service's side). Try again later, or add the free model on this computer.", { provider: "online" });
    throw new ProviderError("transient", "Couldn't reach the free online model. Check the internet connection and try again.", { provider: "online" });
  }
  if (!text.trim()) throw new ProviderError("transient", "The free online model gave an empty answer. Try again later.", { provider: "online" });
  return { model: MODEL, name: MODEL_NAME };
}

export async function listModels() {
  return [{ id: MODEL, name: MODEL_NAME, tools: true }];
}
