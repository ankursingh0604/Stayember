// The failover engine. Every request (chat, background task, or another app through
// the /v1 endpoint) goes through here.
//
// Order: the user's main account first, then their backup models.
// When a model runs out of usage, signs out, or is down, it is put on a cooldown and
// the same request moves to the next model right away, with no user action. When the
// main account's cooldown ends, the next request tries it first again.
import { ProviderError, plainMessage } from "./errors.js";
import * as openai from "./providers/openai.js";
import * as gemini from "./providers/gemini.js";
import * as anthropic from "./providers/anthropic.js";
import * as openrouter from "./providers/openrouter.js";
import { canTakeOver } from "./providers/openrouter.js";
import * as claudecode from "./providers/claudecode.js";
import * as local from "./providers/local.js";
import * as online from "./providers/online.js";
import { zai, groq, FREE_ORDER } from "./providers/free.js";
import path from "node:path";
import { attachFiles, capacity } from "./files/prompt.js";
import { fitWork } from "./work/fit.js";
import { fitLevel, knownLevels } from "./effort.js";
import { openrouterUsage, usageKey, usageView } from "./usage.js";

export const PROVIDER_NAMES = {
  openai: "ChatGPT",
  "claude-code": "Claude (your plan)",
  gemini: "Gemini",
  anthropic: "Claude API",
  openrouter: "More free models",
  zai: "GLM",
  groq: "GPT-OSS",
  online: "Free online model",
  local: "On this computer",
};
export const defaultProviders = { openai, gemini, anthropic, openrouter, "claude-code": claudecode, online, local, zai, groq };
// Personal plans, used through the user's own sign-in. They only answer Stayember's own chat
// and tasks: OpenAI's Sign in with ChatGPT terms (3.1) forbid giving other tools access to
// the plan, and Anthropic keeps Claude plan sign-ins for its own apps. Requests from other
// apps (/v1) use API keys, free models and the model on this computer instead.
export const PLAN_SIGN_INS = ["openai", "claude-code"];
// Free backups Stayember provides itself; users don't connect anything for these.
export const BUILT_IN = ["local"];

// The main model and its backups together, when the user picks them.
export const MAX_MODELS = 6;
// Free OpenRouter models used when the user picks no backups. The day's requests are shared,
// but each model can be busy or down by itself.
const AUTO_OPENROUTER = 4;

const MIN = 60_000;
const AGAIN_AFTER = [2000, 8000];

// A time for the activity log. Limits can reset days later, so other days are named.
export function whenText(t, now = Date.now()) {
  const d = new Date(t);
  const today = d.toDateString() === new Date(now).toDateString();
  return d.toLocaleString([], { ...(today ? {} : { weekday: "short", month: "short", day: "numeric" }), hour: "numeric", minute: "2-digit" });
}

export function targetLabel(t) {
  if (!t) return "";
  if (["openrouter", "zai", "groq"].includes(t.provider)) return `${t.name || t.model} (free)`;
  if (t.provider === "online") return `${t.name || t.model} (free online)`;
  if (t.provider === "local") return `${t.name || t.model} (on this computer)`;
  return `${PROVIDER_NAMES[t.provider] || t.provider}${t.model ? ` · ${t.name || t.model}` : ""}`;
}

// Adds a provider's report ({ model } or { effort }) to what is known about a reply.
export function mergeExact(exact, { model, effort }) {
  return { ...exact, ...(model ? { model } : {}), ...(effort ? { effort } : {}) };
}

// When a model stops mid-reply, the next model gets the text so far and this request.
export const CONTINUE_PROMPT =
  "Your previous reply (above) was cut off before it was finished. Carry on from exactly where it stops, starting with the very next word. Repeat nothing that is already there, add no introduction and don't mention this message.";

// A message from a service, to put inside a longer line of Stayember's own.
export const bare = (message) => String(message || "").trim().replace(/[.!\s]+$/, "");

// A reply can stop inside a word, and models don't reliably finish half a word. So the last
// word is left out of what the next model gets, and that model writes it in full.
function withoutLastWord(text) {
  const cut = text.match(/\S+$/)?.[0] || "";
  // Languages written without spaces have no such word, and very long ones are links or data.
  const whole = cut.length === text.length || cut.length > 40 || /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]/u.test(cut);
  return whole ? text : text.slice(0, text.length - cut.length);
}

// Joins a cut-off reply and its continuation, dropping any text the continuation repeated.
// The end of the cut-off part can change: its last word is the next model's.
export function joinContinuation(cutOff, after) {
  if (!cutOff || !after.trim()) return cutOff || after;
  const before = withoutLastWord(cutOff);
  // Compared with every gap as one space, as models repeat words with other line breaks.
  const end = before.slice(-600).replace(/\s+/g, " ").trimEnd();
  let start = "";
  const at = []; // where each character of start ends in after
  for (let i = after.search(/\S/); i < after.length && start.length < 300; i++) {
    const gap = /\s/.test(after[i]);
    if (gap && start.endsWith(" ")) at[at.length - 1] = i + 1;
    else {
      start += gap ? " " : after[i];
      at.push(i + 1);
    }
  }
  let rest = after;
  for (let n = Math.min(end.length, start.length); n >= 1; n--) {
    // Only repeats that start at a word, and short ones only when they are whole words, so
    // "cat" + "catalog" isn't mistaken for one.
    const startsWord = end.length === n || end[end.length - n - 1] === " ";
    const endsWord = n > 1 ? !/[\p{L}\p{N}]/u.test(start[n] || " ") : start[n] === " ";
    if (startsWord && (n >= 5 || endsWord) && end.endsWith(start.slice(0, n))) {
      rest = after.slice(at[n - 1]);
      break;
    }
  }
  if (/\s$/.test(before)) {
    const text = rest.replace(/^[ \t]+/, "");
    if (/^[.,;:!?)\]]+(\s|$)/.test(text)) {
      const kept = before.trimEnd();
      // The next model went on with a sentence that had ended: one mark, not two.
      if (/[.!?…]$/.test(kept) && /^[.,;:]/.test(text)) return /^[,;:]/.test(text) && /[^.]\.$/.test(kept) ? kept.slice(0, -1) + text : before + text.replace(/^[.,;:]+\s*/, "");
      return kept + text;
    }
    return /^\n/.test(text) ? before.trimEnd() + text : before + text;
  }
  const needsSpace = rest === after && /^[A-Za-z0-9]/.test(rest);
  return before + (needsSpace ? " " : "") + rest;
}

// Builds the follow-up request that asks the next model to continue a cut-off reply.
export function continuationMessages(messages, partialText) {
  return [...messages, { role: "assistant", content: withoutLastWord(partialText).trimEnd() }, { role: "user", content: CONTINUE_PROMPT }];
}

export class Engine {
  constructor(store, { providers = defaultProviders, now = () => Date.now(), files = null } = {}) {
    this.store = store;
    this.files = files; // FileStore, for requests with attached files
    this.providers = providers;
    this.now = now;
    this.dropped = new Map(); // models that were busy or dropped the connection -> { until, goes }
  }

  get settings() {
    return this.store.state.settings;
  }

  log(type, text) {
    this.store.update((s) => {
      s.activity.unshift({ at: this.now(), type, text });
      s.activity.length = Math.min(s.activity.length, 200);
    });
  }

  // Credentials for a provider, refreshing ChatGPT tokens when needed.
  async account(provider) {
    const acct = this.store.state.accounts[provider];
    if (!acct) throw new ProviderError("auth", `${PROVIDER_NAMES[provider]} is not connected.`, { provider });
    if (provider === "openai") {
      return this.providers.openai.freshAccount(acct, {
        save: (next) => this.store.update((s) => (s.accounts.openai = next)),
      });
    }
    if (provider === "claude-code") return { ...acct, effort: this.settings.claudeEffort || "", workdir: path.join(this.store.dir, "claude-work") };
    return acct;
  }

  // The effort levels a model takes. ChatGPT, the Claude API and OpenRouter report them with
  // their model lists, which are kept for an hour; the rest come from the table in effort.js.
  async effortLevels(t) {
    if (t.provider === "claude-code") return claudecode.EFFORTS;
    if (["openai", "anthropic", "openrouter"].includes(t.provider)) {
      const list = await this.modelList(t.provider);
      // No model picked on the Claude API means its default model.
      const model = t.model || (t.provider === "anthropic" ? anthropic.DEFAULT_MODEL : "");
      const levels = list?.find((m) => m.id === model)?.levels;
      if (levels) return levels;
    }
    return knownLevels(t.provider, t.model);
  }

  async modelList(provider) {
    const acct = this.store.state.accounts[provider];
    const known = (this.lists ||= new Map()).get(provider);
    const id = acct?.subject || acct?.key;
    if (known && known.id === id && this.now() < known.until) return known.list;
    const entry = { id, until: this.now() + 60 * MIN };
    let timer;
    const late = new Promise((resolve) => (timer = setTimeout(resolve, 4000, null)));
    const load = (async () => {
      const list = provider === "openrouter" ? await this.providers.openrouter.listFreeModels() : await this.providers[provider].listModels(await this.account(provider));
      entry.until = this.now() + 60 * MIN;
      return list;
    })().catch(() => ((entry.until = this.now() + MIN), null)); // try again in a minute
    entry.list = Promise.race([load, late]).then((list) => {
      clearTimeout(timer);
      if (!list) entry.until = this.now() + MIN;
      return list;
    });
    this.lists.set(provider, entry);
    return entry.list;
  }

  // The level this model runs on next: the one picked for its account, fitted to the model.
  // "" leaves it to the service.
  async effortFor(t) {
    const picked = this.settings.efforts?.[t.provider];
    return picked ? fitLevel(picked, await this.effortLevels(t)) : "";
  }

  // Free backups that need no account: the free online model (once the user turns it
  // on) and the free model on this computer (once it's set up).
  builtInBackups(needsTools) {
    const s = this.store.state;
    const list = [];
    if (this.providers.online && s.accounts.online) list.push({ provider: "online", model: s.accounts.online.model || "openai", name: s.accounts.online.name || "GPT-6 Luna" });
    if (this.providers.local && s.accounts.local?.model) list.push({ provider: "local", model: s.accounts.local.model, name: s.accounts.local.name });
    return list;
  }

  // Backups the user chose, or the best free models when they chose none.
  async backups(needsTools) {
    const s = this.store.state;
    // A backup that is made the main model later is not its own backup.
    const chosen = (s.backups || []).filter((b) => s.accounts[b.provider] && !(b.provider === s.primary?.provider && b.model === s.primary?.model));
    if (chosen.length) return chosen.slice(0, this.settings.backupCount);
    // Automatic: free models on the user's own connected accounts, then Stayember's
    // built-in free backups, which need no account.
    const free = [];
    for (const provider of FREE_ORDER) {
      const acct = s.accounts[provider];
      // A Gemini key connected as a main account may be a paid one, so only keys
      // from the free models dialog (acct.free) are used without the user picking them.
      if (!acct || s.primary?.provider === provider || (provider !== "openrouter" && !acct.free)) continue;
      try {
        const models = provider === "openrouter" ? (await this.providers.openrouter.listFreeModels()).filter(canTakeOver) : acct.models;
        free.push(
          ...models
            .filter((m) => !needsTools || m.tools !== false)
            .slice(0, AUTO_OPENROUTER)
            .map((m) => ({ provider, model: m.id, name: m.name })),
        );
      } catch {}
    }
    // The small "lite" models only when the stronger ones are out.
    const small = (m) => /-lite$/.test(m.model);
    return [...free.filter((m) => !small(m)), ...free.filter(small), ...this.builtInBackups(needsTools)];
  }

  async chain(request = {}) {
    const s = this.store.state;
    const list = [];
    if (s.primary && s.accounts[s.primary.provider]) list.push({ ...s.primary, role: "main" });
    for (const b of await this.backups(!!request.tools?.length)) list.push({ ...b, role: "backup" });
    // A check of the backups' work is for the main model alone.
    if (request.mainOnly) list.splice(0, Infinity, ...list.filter((t) => t.role === "main"));
    const usable = request.external ? list.filter((t) => !PLAN_SIGN_INS.includes(t.provider)) : list;
    // Some connectors (Claude Code) can't serve another app's tool calls.
    // Work in a folder is different: Claude Code does it with its own tools. The free online
    // model allows one short reply every 45 seconds, which is too little for that.
    if (request.work) return usable.filter((t) => t.provider !== "online" && (this.providers[t.provider]?.ownTools || this.providers[t.provider]?.supportsTools !== false));
    if (request.tools?.length) return usable.filter((t) => this.providers[t.provider]?.supportsTools !== false);
    return usable;
  }

  // Main accounts cool down as a whole; free models cool down one by one.
  cooldownKey(t) {
    return t.role === "main" ? t.provider : `${t.provider}:${t.model}`;
  }

  coolingUntil(t) {
    return this.store.state.cooldowns[this.cooldownKey(t)] || 0;
  }

  coolDown(t, err) {
    // Why it is resting, so the screen doesn't call every problem "out of usage".
    this.store.update((s) => ((s.coolReasons ||= {})[this.cooldownKey(t)] = err.kind));
    if (err.resetsAt) {
      // The provider told us when the limit resets: try again right then.
      this.store.update((s) => {
        s.cooldowns[this.cooldownKey(t)] = Math.max(err.resetsAt, this.now() + MIN);
      });
      return;
    }
    const minutes =
      err.kind === "gone"
        ? 12 * 60
        : err.kind === "transient"
          ? 2
          : t.role === "main"
            ? this.settings.retryMainMinutes
            : this.settings.backupCooldownMinutes;
    this.store.update((s) => {
      s.cooldowns[this.cooldownKey(t)] = this.now() + minutes * MIN;
    });
  }

  // A busy service or a dropped connection is often over in seconds, so when no other model is
  // ready the model gets two more goes, after a short wait, before its rest is over.
  noteDropped(t) {
    const key = this.cooldownKey(t);
    if (!(this.dropped.get(key)?.until > this.now())) this.dropped.set(key, { until: this.now() + 2 * MIN, goes: 0 });
  }

  async oneMoreGo(t, signal) {
    const d = this.dropped.get(this.cooldownKey(t));
    if (!d || d.goes >= AGAIN_AFTER.length || d.until <= this.now()) return false;
    await this.pause(AGAIN_AFTER[d.goes++], signal);
    return true;
  }

  pause(ms, signal) {
    return new Promise((resolve, reject) => {
      const stop = () => (clearTimeout(timer), reject(new Error("stopped")));
      const timer = setTimeout(() => (signal?.removeEventListener("abort", stop), resolve()), ms);
      if (signal?.aborted) stop();
      else signal?.addEventListener("abort", stop, { once: true });
    });
  }

  status() {
    const s = this.store.state;
    const now = this.now();
    const cooling = Object.entries(s.cooldowns)
      .filter(([, until]) => until > now)
      .map(([key, until]) => ({ key, until }));
    const mainCooling = s.primary ? (s.cooldowns[s.primary.provider] || 0) > now : false;
    // Once the main model's rest is over, the next message goes to it again.
    return { onBackup: !!s.onBackup && mainCooling, mainCooling, cooling, lastUsed: s.lastUsed || null };
  }

  // The request as this model should get it: attached files put in (long ones read
  // through in parts with this same model), pictures only for models that see them.
  async *prepare(t, acct, request, signal) {
    let info = {};
    if (t.provider === "openrouter") {
      const list = await this.providers.openrouter.listFreeModels().catch(() => []);
      info = list.find((m) => m.id === t.model) || {};
    }
    if (request.work) return fitWork(request.messages, capacity(t, info));
    const call = async (messages) => {
      let text = "";
      for await (const ev of this.providers[t.provider].stream(acct, { messages, model: t.model }, { signal })) if (ev.type === "text") text += ev.text;
      return text;
    };
    return yield* attachFiles(request.messages, { store: this.files, cap: capacity(t, info), call, topic: request.topic, skip: CONTINUE_PROMPT });
  }

  // Streams one request with automatic failover. Yields the provider events plus
  // { type: "using", target } once a model starts answering, and { type: "meta", model, effort }
  // when the provider reports exactly what the reply ran on. While a long file is read in
  // parts, { type: "reading", file, from, to, label } comes before "using".
  async *run(request, { signal } = {}) {
    const targets = await this.chain(request);
    if (!targets.length) {
      throw new ProviderError("auth", request.external ? "Other apps can't use your ChatGPT or Claude plan through Stayember. Connect a free model or an API key in Models first." : request.work ? "Connect an AI account that can work with files first, for example: stayember connect chatgpt, claude or gemini" : "Connect an AI account first.", {});
    }
    // Another app skipping the user's plan isn't the plan running out, so the screen's
    // "on backup" state stays as it is.
    const quiet = request.external && PLAN_SIGN_INS.includes(this.store.state.primary?.provider);
    const now = this.now();
    let lastError = null;
    let previous = null;
    let skipped; // why the main model is resting, if it is
    const order = [...targets.map((t) => ({ t })), ...AGAIN_AFTER.flatMap(() => targets.map((t) => ({ t, again: true })))];
    for (const { t, again } of order) {
      if (again) {
        if (!(await this.oneMoreGo(t, signal))) continue;
      } else if (this.coolingUntil(t) > now) {
        if (t.role === "main") skipped = this.store.state.coolReasons?.[this.cooldownKey(t)];
        continue;
      }
      let started = false;
      let early = null; // details reported before the first text; not a started reply yet
      try {
        let acct = await this.account(t.provider);
        // Other apps keep the service's own effort; Claude Code's comes with its account.
        if (!request.external && t.provider !== "claude-code") acct = { ...acct, effort: await this.effortFor(t) };
        const { topic, external, ...rest } = request;
        const prep = this.prepare(t, acct, request, signal);
        let step;
        while (!(step = await prep.next()).done) yield { ...step.value, label: targetLabel(t), provider: t.provider, model: t.model || "" };
        for await (const ev of this.providers[t.provider].stream(acct, { ...rest, messages: step.value, model: t.model }, { signal })) {
          if (ev.type === "usage") {
            this.noteUsage(t, ev.usage);
            continue;
          }
          if (ev.type === "meta") {
            if (started) quiet || this.noteExact(ev);
            else {
              early = { ...early, ...ev };
              continue;
            }
          }
          if (!started) {
            started = true;
            if (!quiet) this.noteServing(t, previous);
            yield { type: "using", target: t, label: targetLabel(t), because: previous?.err.kind || skipped, ...(previous ? { insteadOf: targetLabel(previous.target) } : {}) };
            if (early) {
              if (!quiet) this.noteExact(early);
              yield early;
            }
          }
          yield ev;
        }
        this.dropped.delete(this.cooldownKey(t));
        if (t.provider === "openrouter") this.askUsageSoon = true;
        if (again) this.store.update((s) => delete s.cooldowns[this.cooldownKey(t)]);
        return;
      } catch (error) {
        if (signal?.aborted) throw error;
        const err = error instanceof ProviderError ? error : new ProviderError("other", plainMessage(error), { provider: t.provider });
        // Whatever stopped a reply halfway, the next model finishes it instead of this one again.
        if (started && err.kind === "other") err.kind = "transient";
        if (["limit", "auth", "transient", "gone"].includes(err.kind)) this.coolDown(t, err);
        // The allowance is shared, so its other models would only refuse one after another.
        if (err.wholeAccount) for (const x of targets) if (x.provider === t.provider && x !== t && !(this.coolingUntil(x) > this.now())) this.coolDown(x, err);
        if (t.provider === "openrouter") this.askUsageSoon = true;
        if (err.kind === "transient" && !err.resetsAt && (started || [500, 502, 503, 529].includes(err.status))) this.noteDropped(t);
        if (started) {
          // Part of the reply was already sent; the caller retries, and the retry skips this model.
          err.partial = true;
          this.log("switch", `${targetLabel(t)} stopped mid-reply: ${bare(err.message)}. The reply is carried on from there.`);
          throw err;
        }
        previous = { target: t, err };
        lastError = err;
      }
    }
    const next = this.nextTryAt(targets);
    const reasons = targets.map((t) => (this.coolingUntil(t) > this.now() ? this.store.state.coolReasons?.[this.cooldownKey(t)] : ""));
    const limit = reasons.every((r) => r === "limit");
    const out = new ProviderError(
      "out",
      /^Couldn't reach the service/.test(lastError?.message || "")
        ? "Couldn't reach your models. Check your internet connection."
        : `${limit ? "All your models are out of usage right now" : "None of your models can answer right now"}${lastError ? ` (last error: ${bare(lastError.message)})` : ""}.`,
      {},
    );
    out.limit = limit;
    out.nextTryAt = next;
    out.resting = targets.some((t) => this.coolingUntil(t) > this.now()); // waiting can help
    if (!this.store.state.outLogged) {
      this.log("out", `${limit ? "Every model is out of usage" : "No model can answer right now"}. Trying again at ${whenText(next, this.now())}.`);
      this.store.update((s) => (s.outLogged = true));
    }
    throw out;
  }

  nextTryAt(targets) {
    const times = targets.map((t) => this.coolingUntil(t)).filter((x) => x > this.now());
    return times.length ? Math.min(...times) : this.now() + 2 * MIN;
  }

  // Records which model is serving and writes switch/return entries to the activity log.
  noteServing(t, previous) {
    const s = this.store.state;
    const wasOnBackup = !!s.onBackup;
    const onBackup = t.role !== "main";
    if (previous) {
      this.log("switch", `${targetLabel(previous.target)}: ${bare(previous.err.message)}. Switched to ${targetLabel(t)}.`);
    } else if (wasOnBackup && !onBackup) {
      this.log("back", `${targetLabel(t)} is working again. Switched back to it.`);
    }
    this.store.update((st) => {
      st.onBackup = onBackup;
      st.outLogged = false;
      st.lastUsed = { at: this.now(), label: targetLabel(t), role: t.role, provider: t.provider, model: t.model || "" };
    });
  }

  // Remembers the exact model and effort of the latest reply, for the side panel.
  noteExact(ev) {
    this.store.update((s) => {
      if (s.lastUsed) s.lastUsed = { ...s.lastUsed, exact: mergeExact(s.lastUsed.exact, ev) };
    });
  }

  // What a service reported about the plan or allowance behind a model (see usage.js).
  noteUsage(t, usage) {
    // A long job reports the same figures again and again.
    const { at = 0, ...last } = this.store.state.usage?.[usageKey(t)] || {};
    if (this.now() - at < MIN && JSON.stringify(last) === JSON.stringify(usage)) return;
    this.store.update((s) => ((s.usage ||= {})[usageKey(t)] = { ...usage, at: this.now() }));
  }

  usage(t) {
    return usageView(this.store.state, t, this.now());
  }

  // Asks OpenRouter how many of today's free requests are left. It costs none of them. Asked
  // again soon after a reply and otherwise every few minutes, only while someone is looking.
  async refreshUsage(targets) {
    if (!targets.some((t) => t.provider === "openrouter")) return;
    const { key } = this.store.state.accounts.openrouter || {};
    if (!key) return;
    const age = this.now() - (this.usageAsked?.key === key ? this.usageAsked.at : 0);
    if (age < (this.askUsageSoon ? 10_000 : 5 * MIN)) return this.usageAsked.done;
    this.askUsageSoon = false;
    const asked = (this.usageAsked = { key, at: this.now() });
    asked.done = (async () => {
      try {
        const usage = openrouterUsage(await this.providers.openrouter.checkKey({ key }, { signal: AbortSignal.timeout(10_000) }), this.now());
        // The account may have been changed or removed meanwhile.
        if (usage && this.store.state.accounts.openrouter?.key === key) this.noteUsage({ provider: "openrouter" }, usage);
      } catch {} // the last figure stays until its day is over
    })();
    return asked.done;
  }

  // Runs a request to completion and returns the assembled reply.
  async complete(request, opts) {
    let content = "";
    const tools = [];
    let finish = "stop";
    let target = null;
    let label = "";
    let exact = null;
    let took = null; // the model that failed just before this one answered
    try {
      for await (const ev of this.run(request, opts)) {
        if (ev.type === "using") {
          ({ target, label } = ev);
          if (ev.insteadOf) took = { label: ev.insteadOf, limit: ev.because === "limit" };
        }
      else if (ev.type === "text") content += ev.text;
      else if (ev.type === "meta") exact = mergeExact(exact, ev);
      else if (ev.type === "tool") {
        const tc = (tools[ev.index] ||= { id: ev.id, type: "function", function: { name: "", arguments: "" } });
        if (ev.id) tc.id = ev.id;
        if (ev.name) tc.function.name += ev.name;
        if (ev.arguments) tc.function.arguments += ev.arguments;
        } else if (ev.type === "finish") finish = ev.reason;
      }
    } catch (err) {
      // Keep what was written before the model stopped, so the next model can carry on from it.
      if (err.partial) Object.assign(err, { partialContent: content, partialLabel: label });
      throw err;
    }
    return { content, tool_calls: tools.filter(Boolean), finish_reason: finish, target, label, exact, took };
  }
}
