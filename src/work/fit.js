// Makes the history of a piece of work fit the model that is about to get it. A backup
// often holds far less than the main model, so old file contents and outputs go first and
// the user's latest request always stays.
import { tokens } from "../files/prompt.js";

const cost = (m) => {
  const text = `${m.content || ""}${m.tool_calls?.length ? JSON.stringify(m.tool_calls) : ""}`;
  return { tokens: tokens(text) + 8, chars: text.length + 40 };
};
const GONE = "[left out to save room, read it again if you need it]";

function lighten(m) {
  if (m.role === "tool" && m.content.length > 300) return { ...m, content: `${m.content.slice(0, 200)}\n${GONE}` };
  if (!m.tool_calls?.length) return m;
  return {
    ...m,
    tool_calls: m.tool_calls.map((tc) => {
      if (tc.function.arguments.length < 400) return tc;
      let args = {};
      try {
        args = JSON.parse(tc.function.arguments);
      } catch {}
      const small = Object.fromEntries(Object.entries(args).map(([k, v]) => [k, typeof v === "string" && v.length > 150 ? `${v.slice(0, 100)} ${GONE}` : v]));
      return { ...tc, function: { ...tc.function, arguments: JSON.stringify(small) } };
    }),
  };
}

export function fitWork(messages, cap) {
  // The tool list and the answer need room as well.
  const max = { tokens: cap.tokens * 0.8 - 900, chars: cap.chars ? cap.chars * 0.8 - 3000 : Infinity };
  // Counted once per message: a long session has thousands, and they are added up many times.
  const costs = new Map();
  const over = (list) => {
    let t = 0;
    let c = 0;
    for (const m of list) {
      if (!costs.has(m)) costs.set(m, cost(m));
      const x = costs.get(m);
      t += x.tokens;
      c += x.chars;
    }
    return Math.max(t / max.tokens, c / max.chars);
  };
  if (over(messages) <= 1) return messages;
  let list = [...messages];
  for (let i = 0; i < list.length - 4 && over(list) > 1; i++) list[i] = lighten(list[i]);

  // Then whole steps, oldest first. A call and its results leave together.
  const system = list.filter((m) => m.role === "system");
  const groups = [];
  for (const m of list) {
    if (m.role === "system") continue;
    if (m.role === "tool" && groups.length) groups.at(-1).push(m);
    else groups.push([m]);
  }
  const asked = groups.findLast((g) => g[0].role === "user" && !g[0].note) || groups.at(-1);
  const flat = () => [...system, ...groups.flat()];
  while (over(flat()) > 1) {
    const i = groups.findIndex((g, n) => g !== asked && n < groups.length - 1);
    if (i < 0) break;
    groups.splice(i, 1);
  }
  // Models want a user message first.
  while (groups.length > 1 && groups[0][0].role !== "user") groups.shift();
  if (!groups.includes(asked)) groups.unshift(asked);
  list = flat();
  // What is left is one step too big for this model: cut its longest texts.
  for (let n = 0; n < 40 && over(list) > 1; n++) {
    const i = list.reduce((best, m, k) => ((m.content?.length || 0) > (list[best].content?.length || 0) ? k : best), 0);
    const text = list[i].content || "";
    if (text.length < 400) break;
    const keep = Math.max(300, Math.floor(text.length * 0.7));
    list[i] = { ...list[i], content: `${text.slice(0, keep * 0.6)}\n[... cut to fit this model ...]\n${text.slice(text.length - keep * 0.4)}` };
  }
  return list;
}
