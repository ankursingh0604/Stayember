import test from "node:test";
import assert from "node:assert/strict";
import zlib from "node:zlib";
import { parseExport, readZipText } from "../public/importer.js";
import { trimHistory } from "../src/server.js";
import { tmpStore } from "./helpers.js";

const chatgpt = [
  {
    title: "Trip plan",
    conversation_id: "c1",
    create_time: 1700000000,
    update_time: 1700000100,
    current_node: "a2",
    mapping: {
      root: { id: "root", message: null, parent: null, children: ["sys"] },
      sys: { id: "sys", message: { author: { role: "system" }, content: { content_type: "text", parts: [""] } }, parent: "root", children: ["u1"] },
      u1: { id: "u1", message: { author: { role: "user" }, content: { content_type: "text", parts: ["Plan Goa"] }, create_time: 1700000010 }, parent: "sys", children: ["a1", "a2"] },
      a1: { id: "a1", message: { author: { role: "assistant" }, content: { content_type: "text", parts: ["old branch"] } }, parent: "u1", children: [] },
      a2: { id: "a2", message: { author: { role: "assistant" }, content: { content_type: "text", parts: ["Day 1: beach"] }, create_time: 1700000020 }, parent: "u1", children: [] },
    },
  },
  { title: "Empty", conversation_id: "c2", mapping: { r: { id: "r", message: null, parent: null, children: [] } }, current_node: "r" },
];

const claude = [
  {
    uuid: "k1",
    name: "Essay help",
    created_at: "2026-01-01T10:00:00Z",
    updated_at: "2026-01-01T11:00:00Z",
    chat_messages: [
      { sender: "human", text: "Fix this", content: [{ type: "text", text: "Fix this" }], attachments: [{ file_name: "essay.txt", extracted_content: "My essay" }] },
      { sender: "assistant", text: "", content: [{ type: "text", text: "Here you go" }] },
    ],
  },
];

test("reads a ChatGPT export, following the branch the user last saw", () => {
  const { source, conversations } = parseExport(chatgpt);
  assert.equal(source, "chatgpt");
  assert.equal(conversations.length, 1, "empty chats are dropped");
  const c = conversations[0];
  assert.equal(c.title, "Trip plan");
  assert.equal(c.importKey, "chatgpt:c1");
  assert.deepEqual(c.messages.map((m) => [m.role, m.content]), [["user", "Plan Goa"], ["assistant", "Day 1: beach"]]);
  assert.equal(c.messages[0].at, 1700000010000);
});

test("reads a Claude export with attachments", () => {
  const { source, conversations } = parseExport(claude);
  assert.equal(source, "claude");
  assert.match(conversations[0].messages[0].content, /Fix this\n\n\[Attached file: essay.txt\]\nMy essay/);
  assert.equal(conversations[0].messages[1].content, "Here you go");
});

test("rejects files that aren't exports", () => {
  assert.throws(() => parseExport({ hello: 1 }), /doesn't look like/);
  assert.throws(() => parseExport([{ a: 1 }]), /No ChatGPT or Claude/);
});

function makeZip(name, text) {
  const data = zlib.deflateRawSync(Buffer.from(text));
  const nameBuf = Buffer.from(name);
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(8, 8);
  local.writeUInt32LE(data.length, 18);
  local.writeUInt32LE(text.length, 22);
  local.writeUInt16LE(nameBuf.length, 26);
  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50, 0);
  central.writeUInt16LE(8, 10);
  central.writeUInt32LE(data.length, 20);
  central.writeUInt32LE(text.length, 24);
  central.writeUInt16LE(nameBuf.length, 28);
  central.writeUInt32LE(0, 42);
  const cdOffset = local.length + nameBuf.length + data.length;
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(1, 8);
  end.writeUInt16LE(1, 10);
  end.writeUInt32LE(central.length + nameBuf.length, 12);
  end.writeUInt32LE(cdOffset, 16);
  const buf = Buffer.concat([local, nameBuf, data, central, nameBuf, end]);
  return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.length);
}

test("reads conversations.json out of the export .zip", async () => {
  const text = JSON.stringify(claude);
  assert.equal(await readZipText(makeZip("data/conversations.json", text)), text);
  await assert.rejects(readZipText(makeZip("users.json", "{}")), /No conversations.json/);
});

test("importing twice doesn't duplicate chats, and imported replies are labelled", () => {
  const store = tmpStore();
  const { conversations } = parseExport(chatgpt);
  assert.deepEqual(store.importConversations(conversations), { added: 1, skipped: 0 });
  assert.deepEqual(store.importConversations(conversations), { added: 0, skipped: 1 });
  const c = store.state.conversations[0];
  assert.equal(c.source, "chatgpt");
  assert.equal(c.messages[1].label, "ChatGPT (imported)");
  assert.equal(c.messages[1].provider, "openai");
  assert.equal(store.listConversations()[0].source, "chatgpt");
  store.renameConversation(c.id, "  Goa trip  ");
  assert.equal(store.getConversation(c.id).title, "Goa trip");
});

test("import ignores bad roles and junk entries", () => {
  const store = tmpStore();
  const r = store.importConversations([null, { messages: [{ role: "system", content: "x" }] }, { title: "ok", messages: [{ role: "user", content: "hi" }, { role: "tool", content: "t" }] }]);
  assert.deepEqual(r, { added: 1, skipped: 2 });
  assert.equal(store.state.conversations[0].messages.length, 1);
});

test("long histories are trimmed to the newest messages, starting on a user turn", () => {
  const msgs = [
    { role: "user", content: "a".repeat(50) },
    { role: "assistant", content: "b".repeat(50) },
    { role: "user", content: "c".repeat(50) },
    { role: "assistant", content: "d".repeat(50) },
    { role: "user", content: "e".repeat(10) },
  ];
  const out = trimHistory(msgs, 130);
  assert.deepEqual(out.map((m) => m.content[0]), ["c", "d", "e"]);
  const big = trimHistory([{ role: "user", content: "x".repeat(500) }], 100);
  assert.equal(big[0].content.length, 100);
});
