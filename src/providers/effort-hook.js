// Claude Code runs this when a reply ends (a Stop hook). It passes back the effort level
// that Claude Code says the reply ran at, which isn't in its normal output.
// Models without effort levels report none, and then this prints nothing.
let input = "";
process.stdin.on("data", (d) => (input += d));
process.stdin.on("end", () => {
  try {
    const level = JSON.parse(input).effort?.level;
    if (level) process.stdout.write(`stayember-effort:${level}`);
  } catch {}
});
