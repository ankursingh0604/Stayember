// Minimal Server-Sent Events reader for fetch() response bodies.
// Yields { event, data } where data is the raw string of the data lines.
export async function* readSSE(body) {
  const decoder = new TextDecoder();
  let buffer = "";
  let event = null;
  let data = [];
  for await (const chunk of body) {
    buffer += typeof chunk === "string" ? chunk : decoder.decode(chunk, { stream: true });
    let idx;
    while ((idx = buffer.indexOf("\n")) >= 0) {
      let line = buffer.slice(0, idx);
      buffer = buffer.slice(idx + 1);
      if (line.endsWith("\r")) line = line.slice(0, -1);
      if (line === "") {
        if (data.length) yield { event, data: data.join("\n") };
        event = null;
        data = [];
      } else if (line.startsWith(":")) {
        continue; // comment / keep-alive
      } else if (line.startsWith("event:")) {
        event = line.slice(6).trim();
      } else if (line.startsWith("data:")) {
        data.push(line.slice(5).replace(/^ /, ""));
      }
    }
  }
  if (data.length) yield { event, data: data.join("\n") };
}
