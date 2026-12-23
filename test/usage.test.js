// What is left of a plan or free allowance: only figures a service reported, and never old ones.
import { test } from "node:test";
import assert from "node:assert/strict";
import { claudeUsage, duration, groqUsage, nextUtcDay, openrouterUsage, usageView } from "../src/usage.js";
import { chainUsage, nearlyOut, usageLines } from "../public/usage.js";
import { Engine } from "../src/engine.js";
import { createApp } from "../src/server.js";
import { ProviderError } from "../src/errors.js";
import { streamChatCompletions } from "../src/providers/chatcompletions.js";
import { connectedStore, fakeProviders, tmpStore } from "./helpers.js";

const HOUR = 3600_000;
const now = Date.UTC(2026, 11, 23, 10, 0);
const sec = (t) => t / 1000;
const time = (t) => new Date(t).toISOString().slice(5, 16);

// As printed by Claude Code 2.1.357 on a real plan.
const REAL = { status: "allowed", resetsAt: 1798036800, rateLimitType: "five_hour", overageStatus: "rejected", overageDisabledReason: "out_of_credits", isUsingOverage: false, unifiedWindows: { five_hour: { utilization: 0.04, resetsAt: 1798036800, status: "allowed" }, seven_day: { utilization: 0.07, resetsAt: 1798059600, status: "allowed" } }, usageScopes: { others: {} } };

test("Claude's report becomes percent used and a reset time for each limit", () => {
  assert.deepEqual(claudeUsage(REAL).windows, [
    { id: "five_hour", used: 4, resetsAt: 1798036800_000 },
    { id: "seven_day", used: 7, resetsAt: 1798059600_000 },
  ]);
  const at = (utilization) => claudeUsage({ unifiedWindows: { five_hour: { utilization, resetsAt: 5 } } }).windows[0].used;
  assert.deepEqual([0, 0.824, 0.996, 1, 1.03].map(at), [0, 82, 99, 100, 100], "100 only when it is really all used");
});

test("an older Claude Code reports only a limit that is close, and a missing figure is never made up", () => {
  assert.deepEqual(claudeUsage({ status: "allowed_warning", rateLimitType: "seven_day", utilization: 0.91, resetsAt: 9 }).windows, [{ id: "seven_day", used: 91, resetsAt: 9000 }]);
  for (const info of [undefined, null, {}, { status: "allowed", isUsingOverage: false }, { status: "allowed", rateLimitType: "five_hour", resetsAt: 9 }, { rateLimitType: "overage", utilization: 0.5, resetsAt: 9 }, { unifiedWindows: { five_hour: { utilization: "0.5", resetsAt: 9 } } }, { unifiedWindows: { five_hour: { utilization: 0.5 } } }, { unifiedWindows: { five_hour: null } }]) {
    assert.equal(claudeUsage(info), null, JSON.stringify(info));
  }
});

test("OpenRouter's count lasts until midnight UTC", () => {
  assert.equal(nextUtcDay(now), Date.UTC(2026, 11, 24));
  assert.equal(nextUtcDay(Date.UTC(2026, 11, 24)), Date.UTC(2026, 11, 25));
  assert.deepEqual(openrouterUsage({ free_model_daily_requests: { limit: 50, remaining: 38, used: 12 } }, now), { left: 38, limit: 50, resetsAt: Date.UTC(2026, 11, 24) });
  for (const key of [null, {}, { free_model_daily_requests: null }, { free_model_daily_requests: { limit: 50 } }, { limit_remaining: 5 }]) assert.equal(openrouterUsage(key, now), null);
});

test("Groq's day of requests is read from its headers", () => {
  const h = (o) => new Headers(o);
  assert.deepEqual(groqUsage(h({ "x-ratelimit-limit-requests": "100", "x-ratelimit-remaining-requests": "87", "x-ratelimit-reset-requests": "3h7m12s", "x-ratelimit-remaining-tokens": "7000" }), now), { left: 87, limit: 100, until: now + 3 * HOUR + 7 * 60_000 + 12_000 });
  assert.equal(groqUsage(h({}), now), null);
  assert.equal(groqUsage(undefined, now), null);
  assert.equal(groqUsage(h({ "x-ratelimit-remaining-requests": "87" }), now), null);
  assert.deepEqual(["2m59.56s", "7.66s", "120ms", "1d2h", "", "soon", null].map(duration), [179_560, 7660, 120, 93_600_000, null, null, null]);
});

test("only Groq's headers are used, as they mean something else elsewhere", async () => {
  const headers = { "x-ratelimit-limit-requests": "100", "x-ratelimit-remaining-requests": "87" };
  const fetchImpl = async () => new Response('data: {"choices":[{"delta":{"content":"hi"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n', { headers });
  const events = async (provider) => {
    const out = [];
    for await (const ev of streamChatCompletions({ url: "u", key: "k", provider, model: "m", messages: [] }, { fetchImpl })) out.push(ev.type);
    return out;
  };
  assert.deepEqual(await events("groq"), ["usage", "text", "finish"]);
  assert.deepEqual(await events("zai"), ["text", "finish"]);
});

test("figures from before a reset or from another account are not shown", () => {
  const claude = { provider: "claude-code", model: "opus" };
  const state = {
    accounts: { "claude-code": { connectedAt: now - HOUR }, openrouter: {}, groq: {} },
    usage: {
      "claude-code": { at: now, windows: [{ id: "five_hour", used: 82, resetsAt: now + HOUR }, { id: "seven_day", used: 31, resetsAt: now + 99 * HOUR }, { id: "seven_day_sonnet", used: 60, resetsAt: now + 99 * HOUR }] },
      openrouter: { at: now, left: 38, limit: 50, resetsAt: now + 14 * HOUR },
      "groq:a": { at: now, left: 87, limit: 100, until: now + HOUR },
    },
  };
  const names = (t, at) => usageView(state, t, at)?.items.map((i) => i.name);
  assert.deepEqual(names(claude, now), ["5-hour limit", "Weekly limit"], "Sonnet's own limit isn't about Opus");
  assert.deepEqual(names({ ...claude, model: "sonnet" }, now), ["5-hour limit", "Weekly limit", "Weekly Sonnet limit"]);
  assert.deepEqual(names(claude, now + 2 * HOUR), ["Weekly limit"]);
  assert.equal(names(claude, now + 100 * HOUR), undefined);
  assert.deepEqual(names({ provider: "openrouter", model: "x" }, now), ["free requests"]);
  assert.equal(names({ provider: "openrouter", model: "x" }, now + 15 * HOUR), undefined);
  assert.deepEqual(names({ provider: "groq", model: "a" }, now), ["daily requests"]);
  assert.equal(names({ provider: "groq", model: "b" }, now), undefined, "Groq counts each model by itself");
  assert.equal(names({ provider: "openai", model: "x" }, now), undefined);
  state.accounts["claude-code"].connectedAt = now + 1;
  assert.equal(names(claude, now + 2), undefined, "connected again since, maybe with another account");
});

test("the words: used or left, when it resets, and how old the figure is", () => {
  const usage = { at: now, items: [{ name: "5-hour limit", used: 82, resetsAt: now + HOUR }, { name: "Weekly limit", used: 31, resetsAt: now + 99 * HOUR }] };
  assert.deepEqual(usageLines(usage, time, now).map((l) => l.text), ["5-hour limit 82% used, resets 12-23T11:00", "Weekly limit 31% used, resets 12-27T13:00"]);
  assert.deepEqual(usageLines(usage, time, now + HOUR / 2).map((l) => l.text), ["5-hour limit 82% used, resets 12-23T11:00", "Weekly limit 31% used, resets 12-27T13:00 (as of 12-23T10:00)"]);
  assert.deepEqual(usageLines({ at: now, items: [{ name: "free requests", left: 38, limit: 50, resetsAt: now + HOUR }] }, time, now), [{ text: "38 of 50 free requests left, resets 12-23T11:00", short: "38 of 50 left", resets: ", resets 12-23T11:00", percent: 24, bar: 76 }]);
  assert.deepEqual(usageLines({ at: now, items: [{ name: "daily requests", left: 0, limit: 100 }] }, time, now), [{ text: "0 of 100 daily requests left", short: "0 of 100 left", resets: "", percent: 100, bar: 0 }]);
  assert.deepEqual(usageLines(null, time, now), []);
  assert.equal(nearlyOut(usage, time, now).text, "5-hour limit 82% used, resets 12-23T11:00");
  assert.equal(nearlyOut(usage, time, now + 2 * HOUR), null, "the close one has reset");
  assert.equal(nearlyOut({ at: now, items: [{ name: "x", used: 79 }] }, time, now), null);
});

test("models on one account show its shared limit once, and a resting model none", () => {
  const usage = { at: now, items: [{ name: "free requests", left: 3, limit: 50, resetsAt: now + HOUR }] };
  const t = (model, extra) => ({ provider: "openrouter", model, usage, ...extra });
  assert.deepEqual(chainUsage([t("a"), t("b")], time, now).map((l) => l.length), [1, 0]);
  assert.deepEqual(chainUsage([t("a", { coolingUntil: 1, coolingReason: "limit" }), t("b", { coolingUntil: 1, coolingReason: "transient" })], time, now).map((l) => l.length), [0, 1]);
});

// ---------------------------------------------------------------- in the app
const report = (used) => ({ windows: [{ id: "five_hour", used, resetsAt: Date.now() + HOUR }] });
const plan = (steps) => ({ async *stream() { const s = steps.shift(); if (s.usage) yield { type: "usage", usage: s.usage }; if (s.fail) throw s.fail; yield { type: "text", text: s.text }; yield { type: "finish", reason: "stop" }; } });
const ask = { messages: [{ role: "user", content: "hi" }] };

test("a report is kept and never passed on, also when the model then says it is out", async () => {
  const store = connectedStore();
  store.update((s) => ((s.accounts["claude-code"] = {}), (s.primary = { provider: "claude-code", model: "opus" })));
  const { providers } = fakeProviders({ openrouter: [{ text: "from free" }] });
  providers["claude-code"] = plan([{ usage: report(95), text: "one" }, { usage: report(100), fail: new ProviderError("limit", "Out", { provider: "claude-code" }) }]);
  const engine = new Engine(store, { providers });
  const events = [];
  for await (const ev of engine.run(ask)) events.push(ev.type);
  assert.deepEqual(events, ["using", "text", "finish"]);
  const main = { provider: "claude-code", model: "opus" };
  assert.equal(engine.usage(main).items[0].used, 95);
  const r = await engine.complete(ask);
  assert.equal(r.content, "from free", "a report alone doesn't count as a started reply");
  assert.equal(engine.usage(main).items[0].used, 100);
});

test("OpenRouter is asked for its count once in a while, and again soon after it was used", async () => {
  const store = connectedStore();
  const { providers } = fakeProviders({ openai: [{ error: "limit" }], openrouter: [{ text: "a" }] });
  let left = 50;
  let asked = 0;
  let clock = Date.now();
  providers.openrouter.checkKey = async () => (asked++, { free_model_daily_requests: { limit: 50, remaining: left, used: 50 - left } });
  const engine = new Engine(store, { providers, now: () => clock });
  const chain = await engine.chain();
  await engine.refreshUsage(chain);
  await engine.refreshUsage(chain);
  assert.equal(asked, 1);
  const t = chain.find((x) => x.provider === "openrouter");
  assert.equal(engine.usage(t).items[0].left, 50);
  await engine.complete(ask);
  left = 49;
  clock += 11_000;
  await engine.refreshUsage(chain);
  assert.equal(engine.usage(t).items[0].left, 49);
  clock += 60_000;
  await engine.refreshUsage(chain);
  assert.equal(asked, 2);
  clock += 6 * 60_000;
  providers.openrouter.checkKey = async () => { throw new Error("down"); };
  await engine.refreshUsage(chain);
  assert.equal(engine.usage(t).items[0].left, 49, "a failed check keeps the last figure");
  await engine.refreshUsage(chain.filter((x) => x.provider !== "openrouter"));
});

test("the model order shows what is left, and disconnecting forgets it", async (t) => {
  const store = tmpStore();
  store.update((s) => ((s.accounts = { "claude-code": {}, openrouter: { key: "k" } }), (s.primary = { provider: "claude-code", model: "opus" })));
  const { providers } = fakeProviders();
  providers["claude-code"] = plan([{ usage: report(82), text: "one" }]);
  providers.openrouter.checkKey = async () => ({ free_model_daily_requests: { limit: 50, remaining: 38, used: 12 } });
  const app = createApp({ store, providers, port: 0, autoStartTasks: false });
  const base = `http://127.0.0.1:${await app.listen(0)}`;
  t.after(() => app.close());
  await app.engine.complete(ask);
  const { chain } = await (await fetch(`${base}/api/chain?count=1`)).json();
  assert.equal(chain[0].usage.items[0].used, 82);
  assert.equal(chain[1].usage.items[0].left, 38);
  await fetch(`${base}/api/disconnect`, { method: "POST", headers: { "Content-Type": "application/json" }, body: '{"provider":"openrouter"}' });
  assert.deepEqual(Object.keys(store.state.usage), ["claude-code"]);
});
