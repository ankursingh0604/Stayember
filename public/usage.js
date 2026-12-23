// The words for what is left of a plan or a free allowance, for the page and the terminal.
// The figures come from the services themselves (src/usage.js). They are as fresh as the last
// report, and use in other apps since then isn't in them, so an older one says its time.
const OLD = 10 * 60_000;
export const NEARLY = 80; // percent used from which it is worth a mention

const percent = (i) => (i.used !== undefined ? i.used : Math.round(((i.limit - i.left) / i.limit) * 100));

// Returns one line for each limit, and says when they were reported:
//   text     "5-hour limit 82% used, resets 4:10 PM"
//   short    "82% used", and resets ", resets 4:10 PM", for where there is less room
//   percent  how much is used; bar: what the words count, used or left
export function usageLines(usage, time, now = Date.now()) {
  const items = (usage?.items || []).filter((i) => !i.resetsAt || i.resetsAt > now);
  return items.map((i, n) => {
    const said = i.used !== undefined ? `${i.name} ${i.used}% used` : `${i.left} of ${i.limit} ${i.name} left`;
    const resets = i.resetsAt ? `, resets ${time(i.resetsAt)}` : "";
    const old = n === items.length - 1 && now - usage.at > OLD ? ` (as of ${time(usage.at)})` : "";
    const short = i.used !== undefined ? `${i.used}% used` : `${i.left} of ${i.limit} left`;
    return { text: `${said}${resets}${old}`, short, resets, percent: percent(i), bar: i.used !== undefined ? i.used : 100 - percent(i) };
  });
}

// The limit closest to running out, once it is nearly used up, with a key.
// The key is the same until the limit resets or another one becomes the closest.
export function nearlyOut(usage, time, now = Date.now()) {
  const items = (usage?.items || []).filter((i) => (!i.resetsAt || i.resetsAt > now) && percent(i) >= NEARLY);
  if (!items.length) return null;
  const i = items.reduce((a, b) => (percent(b) > percent(a) ? b : a));
  return { ...usageLines({ at: usage.at, items: [i] }, time, now)[0], key: `${i.name} ${i.resetsAt || ""}` };
}

// Models on one account share its limits, so each line is shown at the first of them only.
// Returns one list of lines for each model in the chain.
export function chainUsage(chain, time, now = Date.now()) {
  const shown = new Set();
  return chain.map((t) => {
    // While it rests for its limit, the reset time is already on the screen.
    const lines = t.coolingUntil && t.coolingReason === "limit" ? [] : usageLines(t.usage, time, now);
    return lines.filter((l) => {
      const key = `${t.provider} ${t.provider === "groq" ? t.model : ""} ${l.text}`;
      return !shown.has(key) && shown.add(key);
    });
  });
}
