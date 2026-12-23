// Attached files: reading many types for real (in the separate reading process), and
// getting their contents to every model, including after a handoff.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { spawn } from "node:child_process";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import { download } from "../src/files/media.js";
import { rtf } from "../src/files/office.js";
import { FileStore } from "../src/files/store.js";
import { Engine } from "../src/engine.js";
import { createApp, trimHistory } from "../src/server.js";
import { toMessagesRequest } from "../src/providers/anthropic.js";
import { toResponsesRequest } from "../src/providers/openai.js";
import { toInput } from "../src/providers/claudecode.js";
import { stream as localStream } from "../src/providers/local.js";
import { connectedStore, fakeProviders } from "./helpers.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "stayember-files-"));
const files = new FileStore(tmp);
after(() => files.close());
const fixture = (n) => fs.readFileSync(path.join(HERE, "fixtures", n));

async function read(name, data = fixture(name), store = files) {
  const { id } = await store.add(name, Readable.from([Buffer.from(data)]));
  for (;;) {
    const f = store.brief(id);
    if (f.status !== "reading") return { ...f, text: store.text(id) };
    await new Promise((r) => setTimeout(r, 50));
  }
}

const EXPECT = [
  ["report.docx", "read", /launch date is 14 March 2027[\s\S]*Hosting\s*\t₹1,250[\s\S]*CONFIDENTIAL HDR[\s\S]*48213/],
  ["report.doc", "partial", /14 March 2027/],
  ["report.rtf", "read", /14 March 2027[\s\S]*₹1,250[\s\S]*48213/],
  ["deck.pptx", "read", /Growth was 18 percent[\s\S]*Speaker notes: Mention the Pune office[\s\S]*Q2 = 19\.25/],
  ["deck.ppt", "partial", /Growth was 18 percent/],
  ["sales.xlsx", "read", /Amount: 500 numbers, sum 205937\.5[\s\S]*2026-01-01,South,100[\s\S]*Secret" \(hidden sheet\)[\s\S]*hidden value,42/],
  ["text.pdf", "read", /ORCHID-19[\s\S]*Meera Rao[\s\S]*read by OCR[\s\S]*48213/],
  ["scan.png", "read", /48213[\s\S]*7,450 rupees/],
  ["mail.eml", "read", /From: Asha[\s\S]*sign by Friday[\s\S]*14 March 2027/],
  ["apiscan.tar.gz", "partial", /SECRET_LIMIT = 37/],
];
for (const [name, status, want] of EXPECT) {
  test(`reads ${name}`, async () => {
    const f = await read(name);
    assert.equal(f.status, status, JSON.stringify(f.notes));
    assert.match(f.text, want);
  });
}

test("a link inside an archive never opens a file of this computer", async () => {
  const f = await read("apiscan.tar.gz"); // holds link -> /etc/passwd
  assert.doesNotMatch(f.text, /root:/);
});

test("text in older encodings, gz, notebooks and CSV figures", async () => {
  assert.match((await read("a.txt", Buffer.from("Caf\xe9 d\xe9j\xe0 vu", "latin1"))).text, /Café déjà vu/);
  assert.match((await read("b.txt", Buffer.from("\ufeffनमस्ते hello", "utf16le"))).text, /नमस्ते hello/);
  assert.match((await read("log.gz", zlib.gzipSync("ERROR at line 991"))).text, /line 991/);
  assert.match((await read("n.ipynb", JSON.stringify({ cells: [{ cell_type: "code", source: ["x = 5"], outputs: [{ text: ["5\n"] }] }] }))).text, /x = 5[\s\S]*Output:\n5/);
  const csv = `name,qty\n${Array.from({ length: 300 }, (_, i) => `"a, ${i}","1,000"`).join("\n")}`;
  assert.match((await read("t.csv", csv)).text, /qty: 300 numbers, sum 300000/);
});

test("files that can't be read say so and why", async () => {
  const locked = await read("locked.pdf");
  assert.equal(locked.status, "unreadable");
  assert.match(locked.notes[0], /password/);
  const cut = await read("cut.xlsx", fixture("sales.xlsx").subarray(0, 3000));
  assert.equal(cut.status, "unreadable");
  assert.match(cut.notes[0], /damaged/);
  const junk = await read("x.bin", crypto.randomBytes(20_000));
  assert.equal(junk.status, "unreadable");
  assert.match(junk.notes[0], /doesn't know/);
});

test("only what was read is kept, and unused files are cleaned up", async () => {
  const f = await read("k.txt", "keep me");
  const g = await read("d.txt", "drop me");
  assert.ok(!fs.existsSync(path.join(tmp, "files", f.id, "original")));
  files.clean(new Set([f.id]), -1);
  assert.ok(files.get(f.id));
  assert.equal(files.get(g.id), null);
});

// ------------------------------------------------------------------ requests
function setup(script) {
  const store = connectedStore();
  const fake = fakeProviders(script);
  const engine = new Engine(store, { providers: fake.providers, files });
  return { store, engine, ...fake };
}

test("when the main model runs out, the backup gets the file's contents too", async () => {
  const f = await read("report.docx");
  const { engine, calls } = setup({ openai: [{ error: "limit" }], openrouter: [{ text: "14 March" }] });
  const r = await engine.complete({ messages: [{ role: "user", content: "When is the launch?", files: [f.id] }] });
  assert.equal(r.content, "14 March");
  assert.equal(calls.length, 2);
  const [main, backup] = calls.map((c) => c.messages[0].content);
  assert.ok(Array.isArray(main), "the main model sees the picture");
  assert.match(main[1].image_url.url, /^data:image\/jpeg;base64,/);
  assert.match(main[0].text, /14 March 2027/);
  assert.equal(typeof backup, "string");
  assert.match(backup, /14 March 2027[\s\S]*When is the launch\?/);
  assert.match(backup, /you can't see/);
});

test("an unreadable file reaches the model as unreadable, not as content", async () => {
  const f = await read("locked.pdf");
  const { engine, calls } = setup({ openai: [{ text: "ok" }] });
  await engine.complete({ messages: [{ role: "user", content: "Summarise", files: [f.id] }] });
  assert.match(calls[0].messages[0].content, /COULD NOT BE READ[\s\S]*password/);
});

test("a long file is read to the end in parts; a backup carries on from the part reached", async () => {
  const lines = Array.from({ length: 30_000 }, (_, i) => `entry ${i}: the quick brown fox jumps over the lazy dog`);
  lines[29_990] = "entry 29990: the vault code is KESTREL";
  const f = await read("long.txt", lines.join("\n"));
  const seen = [];
  const note = (req) => {
    const text = req.messages.at(-1).content;
    seen.push(text);
    return { text: /KESTREL/.test(text) ? "The vault code is KESTREL." : "Nothing relevant." };
  };
  const { engine, calls } = setup({ openai: [note, note, { error: "limit" }], openrouter: Array(40).fill(note) });
  const events = [];
  let answer = "";
  for await (const ev of engine.run({ messages: [{ role: "user", content: "What is the vault code?", files: [f.id] }] })) {
    if (ev.type === "reading") events.push(ev);
    if (ev.type === "text") answer += ev.text;
  }
  assert.match(answer, /KESTREL/);
  assert.equal(events[0].from, 0);
  assert.equal(events.at(-1).to, 100);
  // Every line was given to some model, and the backup didn't start over.
  const parts = seen.filter((t) => t.includes("<part>"));
  const given = new Set(parts.flatMap((t) => [...t.matchAll(/entry (\d+):/g)].map((m) => Number(m[1]))));
  assert.equal(given.size, 30_000);
  const firstBackup = calls.find((c) => c.provider === "openrouter").messages[0].content;
  assert.doesNotMatch(firstBackup, /entry 0:/);
  assert.match(calls.at(-1).messages[0].content, /Notes on 0% to[\s\S]*KESTREL[\s\S]*What is the vault code\?/);
});

test("pictures are sent in each provider's own format", () => {
  const messages = [{ role: "user", content: [{ type: "text", text: "look" }, { type: "image_url", image_url: { url: "data:image/jpeg;base64,QUJD" } }] }];
  assert.deepEqual(toMessagesRequest(messages).messages[0].content[1], { type: "image", source: { type: "base64", media_type: "image/jpeg", data: "QUJD" } });
  assert.deepEqual(toResponsesRequest(messages).input[0].content[1], { type: "input_image", image_url: "data:image/jpeg;base64,QUJD", detail: "auto" });
  const cc = toInput(messages);
  assert.deepEqual(cc.args, ["--input-format", "stream-json"]);
  assert.equal(JSON.parse(cc.stdin).message.content[0].source.data, "QUJD");
  assert.deepEqual(toInput([{ role: "user", content: "plain" }]).args, []);
});

test("the model on this computer gets enough memory for a long prompt", async () => {
  let sent;
  const fetchImpl = async (url, o) => {
    sent = { url, body: JSON.parse(o.body) };
    return new Response(`${JSON.stringify({ message: { content: "Hi" } })}\n${JSON.stringify({ done: true, done_reason: "stop" })}\n`);
  };
  const out = [];
  for await (const ev of localStream({ model: "m" }, { messages: [{ role: "user", content: "word ".repeat(6000) }] }, { fetchImpl })) out.push(ev);
  assert.match(sent.url, /\/api\/chat$/);
  assert.ok(sent.body.options.num_ctx >= 8192);
  assert.deepEqual(out, [{ type: "text", text: "Hi" }, { type: "finish", reason: "stop" }]);
});

test("trimming a long chat keeps its files", () => {
  const long = "x".repeat(60_000);
  const out = trimHistory([{ role: "user", content: long, files: ["a"] }, { role: "assistant", content: long }, { role: "user", content: "and?" }]);
  assert.equal(out.length, 1);
  assert.deepEqual(out[0].files, ["a"]);
});

// ------------------------------------------------------------------ the app and terminal
async function app(script) {
  const store = connectedStore();
  const fake = fakeProviders(script);
  const a = createApp({ store, providers: fake.providers, port: 0 });
  const port = await a.listen(0);
  return { a, store, calls: fake.calls, port, base: `http://127.0.0.1:${port}` };
}

test("server: upload, chat with a file, a follow-up question, and delete", async (t) => {
  const s = await app({ openai: [{ text: "37" }, { text: "still 37" }] });
  t.after(() => s.a.close());
  const up = await (await fetch(`${s.base}/api/files?name=${encodeURIComponent("main [1].py")}`, { method: "POST", headers: { "Content-Type": "application/octet-stream" }, body: "LIMIT = 37" })).json();
  let f = up;
  while (f.status === "reading") f = await (await fetch(`${s.base}/api/files/${up.id}`)).json();
  assert.equal(f.status, "read");
  assert.equal((await (await fetch(`${s.base}/api/files/${up.id}/text`)).json()).text, "LIMIT = 37");
  const post = (p, body) => fetch(s.base + p, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  await (await post("/api/chat", { text: "", files: [up.id] })).text();
  const convo = s.store.state.conversations[0];
  assert.match(convo.title, /^main \[1/, "a chat started with only a file is named after it");
  await (await post("/api/chat", { conversationId: convo.id, text: "sure?" })).text();
  assert.match(s.calls[1].messages[0].content, /LIMIT = 37/, "the follow-up still has the file");
  await post(`/api/conversations/${convo.id}`, { action: "delete" });
  assert.equal((await fetch(`${s.base}/api/files/${up.id}`)).status, 404);
});

test("server: other sites can't upload, and odd ids are refused", async (t) => {
  const s = await app({});
  t.after(() => s.a.close());
  const code = await new Promise((resolve) => {
    const r = http.request(`${s.base}/api/files?name=x`, { method: "POST", headers: { "Content-Type": "application/octet-stream", Origin: "https://evil.example" } }, (res) => (res.resume(), resolve(res.statusCode)));
    r.end("x");
  });
  assert.equal(code, 403);
  assert.equal((await fetch(`${s.base}/api/files/not-an-id`)).status, 404);
  assert.equal((await fetch(`${s.base}/api/chat`, { method: "POST", headers: { "Content-Type": "application/octet-stream" }, body: "{}" })).status, 403);
});

test("tasks: every step gets the attached file", async (t) => {
  const plan = { text: '{"steps":[{"title":"One"},{"title":"Two"}]}' };
  const s = await app({ openai: [plan, { text: "a" }, { text: "b" }, { text: "final" }] });
  t.after(() => s.a.close());
  const { id } = await s.a.engine.files.add("brief.txt", Readable.from([Buffer.from("Budget is 900")]));
  while (s.a.engine.files.get(id).status === "reading") await new Promise((r) => setTimeout(r, 50));
  const task = s.a.tasks.create("Write it up", [id]);
  while (s.a.tasks.get(task.id).status !== "done") await new Promise((r) => setTimeout(r, 20));
  assert.equal(s.calls.length, 4);
  for (const c of s.calls) assert.match(c.messages[1].content, /Budget is 900/);
});

test("stayember ask --file reads the file and sends it", async (t) => {
  const s = await app({ openai: [{ text: "It is 14 March." }] });
  t.after(() => s.a.close());
  const child = spawn(process.execPath, [path.join(HERE, "..", "bin", "stayember.js"), "ask", "launch date?", "--file", path.join(HERE, "fixtures", "report.rtf")], { env: { ...process.env, STAYEMBER_PORT: String(s.port), STAYEMBER_NO_SPAWN: "1", NO_COLOR: "1" } });
  let out = "";
  child.stdout.on("data", (d) => (out += d));
  child.stderr.on("data", (d) => (out += d));
  await new Promise((r) => child.on("close", r));
  assert.match(out, /✓ Read report\.rtf[\s\S]*It is 14 March\./);
  const [text, picture] = s.calls[0].messages[0].content;
  assert.match(text.text, /14 March 2027/);
  assert.equal(picture.type, "image_url", "the picture inside the file is sent too");
});

test("a picture in a rich text file that can't be read is mentioned", () => {
  const png = "89504e47".repeat(60);
  const r = rtf(`{\\rtf1 Hello {\\*\\shppict{\\pict\\pngblip ${png}}}{\\nonshppict{\\pict\\wmetafile8 ${png}}}{\\pict\\wmetafile8 ${png}}}`);
  assert.equal(r.images.length, 1);
  assert.equal(r.status, "partial");
  assert.deepEqual(r.notes, ["1 picture inside the document could not be read."]);
});

test("a download that drops carries on from where it stopped, and two readers share it", async (t) => {
  const data = crypto.randomBytes(400_000);
  const asked = [];
  const server = http.createServer((req, res) => {
    asked.push(req.headers.range || "all");
    const from = Number(/bytes=(\d+)/.exec(req.headers.range || "")?.[1] || 0);
    res.writeHead(from ? 206 : 200, { "Content-Length": data.length - from, ETag: '"v1"' });
    if (asked.length < 3) res.write(data.subarray(from, from + 150_000), () => setTimeout(() => res.destroy(), 50));
    else res.end(data.subarray(from));
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => server.close());
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "stayember-dl-"));
  const file = path.join(dir, "model");
  const url = `http://127.0.0.1:${server.address().port}/m`;
  const waits = [5, 5, 5];
  await Promise.all([download(url, file, null, { waits }), download(url, file, null, { waits })]);
  assert.ok(fs.readFileSync(file).equals(data));
  assert.equal(asked.length, 3, asked.join(" "));
  assert.match(asked[1], /^bytes=[1-9]\d*-$/);
  server.close();
  await assert.rejects(download(`http://127.0.0.1:1/m`, path.join(dir, "x"), null, { waits: [1] }), /stopped partway\. Check your internet connection/);
});
