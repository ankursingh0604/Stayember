// Reads chat history exported from ChatGPT or Claude so it can be continued in Stayember.
// Works in the browser and in Node (used by the tests). Nothing here talks to the network.
//
// ChatGPT: Settings > Data controls > Export data. The email has a .zip with conversations.json.
// Claude:  Settings > Privacy > Export data. The email has a .zip with conversations.json.

const MAX_ATTACHMENT = 20_000;

function chatgptText(message) {
  const c = message?.content;
  if (!c || !["text", "multimodal_text"].includes(c.content_type)) return "";
  return (c.parts || []).filter((p) => typeof p === "string").join("\n").trim();
}

function fromChatGPT(conv) {
  const mapping = conv.mapping || {};
  // Follow the branch the user last saw, from current_node back to the root.
  let id = conv.current_node;
  if (!id || !mapping[id]) {
    const leaves = Object.values(mapping).filter((n) => !n.children?.length);
    id = leaves.sort((a, b) => (b.message?.create_time || 0) - (a.message?.create_time || 0))[0]?.id;
  }
  const chain = [];
  const seen = new Set();
  while (id && mapping[id] && !seen.has(id)) {
    seen.add(id);
    chain.push(mapping[id]);
    id = mapping[id].parent;
  }
  chain.reverse();
  const messages = [];
  for (const node of chain) {
    const m = node.message;
    const role = m?.author?.role;
    if (role !== "user" && role !== "assistant") continue;
    if (m.metadata?.is_visually_hidden_from_conversation) continue;
    const content = chatgptText(m);
    if (!content) continue;
    messages.push({ role, content, at: m.create_time ? Math.round(m.create_time * 1000) : undefined });
  }
  const created = conv.create_time ? Math.round(conv.create_time * 1000) : undefined;
  const updated = conv.update_time ? Math.round(conv.update_time * 1000) : created;
  return {
    source: "chatgpt",
    importKey: `chatgpt:${conv.conversation_id || conv.id || `${conv.title}:${conv.create_time}`}`,
    title: conv.title || "ChatGPT chat",
    updatedAt: updated,
    messages,
  };
}

function claudeText(msg) {
  const blocks = Array.isArray(msg.content) ? msg.content.filter((b) => b?.type === "text" && b.text) : [];
  let text = blocks.length ? blocks.map((b) => b.text).join("\n") : msg.text || "";
  for (const a of msg.attachments || []) {
    if (a?.extracted_content) text += `\n\n[Attached file: ${a.file_name || "file"}]\n${String(a.extracted_content).slice(0, MAX_ATTACHMENT)}`;
  }
  return text.trim();
}

function fromClaude(conv) {
  const messages = [];
  for (const m of conv.chat_messages || []) {
    const role = m.sender === "human" ? "user" : m.sender === "assistant" ? "assistant" : null;
    if (!role) continue;
    const content = claudeText(m);
    if (!content) continue;
    messages.push({ role, content, at: m.created_at ? Date.parse(m.created_at) || undefined : undefined });
  }
  return {
    source: "claude",
    importKey: `claude:${conv.uuid || `${conv.name}:${conv.created_at}`}`,
    title: conv.name || "Claude chat",
    updatedAt: Date.parse(conv.updated_at || conv.created_at || "") || undefined,
    messages,
  };
}

// Takes the parsed conversations.json from either service.
export function parseExport(data) {
  const list = Array.isArray(data) ? data : Array.isArray(data?.conversations) ? data.conversations : null;
  if (!list) throw new Error("This doesn't look like a ChatGPT or Claude export (conversations.json).");
  const out = [];
  let source = null;
  for (const conv of list) {
    if (!conv || typeof conv !== "object") continue;
    let c = null;
    if (conv.mapping) c = fromChatGPT(conv);
    else if (Array.isArray(conv.chat_messages)) c = fromClaude(conv);
    if (!c) continue;
    source ||= c.source;
    if (c.messages.length) out.push(c);
  }
  if (!source) throw new Error("No ChatGPT or Claude conversations found in this file.");
  return { source, conversations: out };
}

// Minimal .zip reader: returns the text of the first entry whose name ends with `name`.
export async function readZipText(buffer, name = "conversations.json") {
  const bytes = new Uint8Array(buffer);
  const view = new DataView(buffer instanceof ArrayBuffer ? buffer : bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let eocd = -1;
  for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 65_557); i--) {
    if (view.getUint32(i, true) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error("This file isn't a valid .zip.");
  const count = view.getUint16(eocd + 10, true);
  let p = view.getUint32(eocd + 16, true);
  const decoder = new TextDecoder();
  for (let n = 0; n < count; n++) {
    if (view.getUint32(p, true) !== 0x02014b50) break;
    const method = view.getUint16(p + 10, true);
    const size = view.getUint32(p + 20, true);
    const nameLen = view.getUint16(p + 28, true);
    const extraLen = view.getUint16(p + 30, true);
    const commentLen = view.getUint16(p + 32, true);
    const local = view.getUint32(p + 42, true);
    const entry = decoder.decode(bytes.subarray(p + 46, p + 46 + nameLen));
    p += 46 + nameLen + extraLen + commentLen;
    if (!entry.endsWith(name)) continue;
    const start = local + 30 + view.getUint16(local + 26, true) + view.getUint16(local + 28, true);
    const data = bytes.subarray(start, start + size);
    if (method === 0) return decoder.decode(data);
    if (method !== 8) throw new Error("This .zip uses a compression type Stayember can't read. Unzip it and pick conversations.json.");
    const stream = new Blob([data]).stream().pipeThrough(new DecompressionStream("deflate-raw"));
    return await new Response(stream).text();
  }
  throw new Error(`No ${name} inside this .zip.`);
}
