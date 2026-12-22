// Claude Code runs this before every tool it uses while it works in the user's folder
// (a PreToolUse hook). It asks Stayember, which asks the user in the terminal, and passes
// the answer back. If anything goes wrong the answer is no.
let input = "";
const answer = (decision, reason) =>
  process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: decision, permissionDecisionReason: reason || "" } }));
process.stdin.on("data", (d) => (input += d));
process.stdin.on("end", async () => {
  try {
    const { tool_name, tool_input } = JSON.parse(input);
    const http = await import("node:http"); // no time limit, unlike fetch: the user may take a while
    const body = JSON.stringify({ secret: process.env.STAYEMBER_WORK_SECRET, tool: tool_name, input: tool_input });
    const r = await new Promise((resolve, reject) => {
      const req = http.request(process.env.STAYEMBER_WORK_URL, { method: "POST", headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) } }, (res) => {
        let text = "";
        res.on("data", (d) => (text += d));
        res.on("end", () => (res.statusCode === 200 ? resolve(JSON.parse(text)) : reject(new Error(`status ${res.statusCode}`))));
        res.on("error", reject);
      });
      req.on("error", reject);
      req.end(body);
    });
    answer(r.allow === true ? "allow" : "deny", r.reason);
  } catch (e) {
    answer("deny", `Stayember couldn't ask the user (${e.message}).`);
  }
});
