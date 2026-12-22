// Small helpers shared by the file readers.
import zlib from "node:zlib";

export const MAX_TEXT = 20_000_000; // characters kept from one file

// A plain-words failure that is shown to the user and to the model.
export class Unreadable extends Error {}

export function result(kind, fields = {}) {
  return { kind, detail: "", text: "", images: [], status: "read", notes: [], ...fields };
}

// ------------------------------------------------------------------ text
// Decodes bytes as text, or returns null when they aren't text.
export function decodeText(buf) {
  if (!buf.length) return "";
  if (buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) return new TextDecoder("utf-8").decode(buf);
  if (buf[0] === 0xff && buf[1] === 0xfe) return new TextDecoder("utf-16le").decode(buf);
  if (buf[0] === 0xfe && buf[1] === 0xff) return new TextDecoder("utf-16be").decode(buf);
  const head = buf.subarray(0, 65_536);
  let zeroEven = 0;
  let zeroOdd = 0;
  let control = 0;
  head.forEach((b, i) => {
    if (b === 0) i % 2 ? zeroOdd++ : zeroEven++;
    else if (b < 32 && b !== 9 && b !== 10 && b !== 13 && b !== 12 && b !== 27) control++;
  });
  if (zeroEven || zeroOdd) {
    // UTF-16 without a marker: nearly every second byte is zero.
    const half = head.length / 2;
    if (zeroOdd > half * 0.6 && zeroEven < half * 0.05) return new TextDecoder("utf-16le").decode(buf);
    if (zeroEven > half * 0.6 && zeroOdd < half * 0.05) return new TextDecoder("utf-16be").decode(buf);
    return null;
  }
  if (control > head.length * 0.02) return null;
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(buf);
  } catch {}
  // Older Windows text. Mostly plain letters with a few accented ones; otherwise it's binary.
  const high = head.reduce((n, b) => n + (b > 127 ? 1 : 0), 0);
  if (high > head.length * 0.3) return null;
  return new TextDecoder("windows-1252").decode(buf);
}

const ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", rsquo: "’", lsquo: "‘", ldquo: "“", rdquo: "”", ndash: "–", mdash: "—", hellip: "…", bull: "•", copy: "©", reg: "®", trade: "™", euro: "€", pound: "£", deg: "°", middot: "·", times: "×" };
export const unescapeXml = (s) =>
  s.replace(/&(#x?[0-9a-f]+|\w+);/gi, (all, e) => {
    if (e[0] !== "#") return ENTITIES[e] ?? all;
    const code = /^#x/i.test(e) ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : all;
  });

export const tidy = (s) => s.replace(/\r\n?/g, "\n").replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();

export function htmlToText(html) {
  return tidy(
    unescapeXml(
      html
        .replace(/<!--[\s\S]*?-->/g, "")
        .replace(/<(script|style|head)\b[\s\S]*?<\/\1\s*>/gi, "")
        .replace(/\s+/g, " ")
        .replace(/<h([1-6])\b[^>]*>/gi, (_, n) => `\n\n${"#".repeat(Number(n))} `)
        .replace(/<li\b[^>]*>/gi, "\n- ")
        .replace(/<\/t[dh]\s*>/gi, "\t")
        .replace(/<(br|\/tr|\/p|\/div|\/h[1-6]|\/li|\/table|\/section|\/blockquote)\b[^>]*>/gi, "\n")
        .replace(/<[^>]+>/g, "")
        .replace(/\s*\n\s*\t/g, "\t"),
    ),
  );
}

export const size = (n) => (n >= 2 ** 30 ? `${(n / 2 ** 30).toFixed(1)} GB` : n >= 2 ** 20 ? `${(n / 2 ** 20).toFixed(1)} MB` : n >= 1024 ? `${Math.round(n / 1024)} KB` : `${n} bytes`);

// ------------------------------------------------------------------ zip (Office files, EPUB…)
// Lists a zip held in memory. Returns Map(name -> { size, read() }).
export function openZip(buf) {
  let end = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65_557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      end = i;
      break;
    }
  }
  if (end < 0) throw new Unreadable("the file is damaged or incomplete (its index is missing)");
  const count = buf.readUInt16LE(end + 10);
  let p = buf.readUInt32LE(end + 16);
  const entries = new Map();
  for (let n = 0; n < count && p + 46 <= buf.length; n++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) break;
    const flags = buf.readUInt16LE(p + 8);
    const method = buf.readUInt16LE(p + 10);
    const packed = buf.readUInt32LE(p + 20);
    const full = buf.readUInt32LE(p + 24);
    const nameLen = buf.readUInt16LE(p + 28);
    const local = buf.readUInt32LE(p + 42);
    const name = buf.toString("utf8", p + 46, p + 46 + nameLen).replace(/\\/g, "/");
    p += 46 + nameLen + buf.readUInt16LE(p + 30) + buf.readUInt16LE(p + 32);
    entries.set(name, {
      size: full,
      encrypted: !!(flags & 1),
      read() {
        if (flags & 1) throw new Unreadable("it is password protected");
        const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
        const data = buf.subarray(start, start + packed);
        if (method === 0) return data;
        if (method !== 8) throw new Unreadable("it uses an unusual compression type");
        return zlib.inflateRawSync(data, { maxOutputLength: 400 * 2 ** 20 });
      },
    });
  }
  return entries;
}

// ------------------------------------------------------------------ tables
export function parseCsv(text, sep) {
  const rows = [];
  let row = [];
  let cell = "";
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch !== '"') cell += ch;
      else if (text[i + 1] === '"') (cell += '"'), i++;
      else quoted = false;
    } else if (ch === '"' && !cell) quoted = true;
    else if (ch === sep) row.push(cell), (cell = "");
    else if (ch === "\n") {
      row.push(cell.replace(/\r$/, ""));
      rows.push(row);
      row = [];
      cell = "";
    } else cell += ch;
  }
  if (cell || row.length) row.push(cell), rows.push(row);
  return rows;
}

const NUMBER = /^[-+(]?\s*[₹$€£]?\s*(\d+|\d{1,3}(,\d{2,3})*,\d{3})(\.\d+)?\s*\)?$/;
export function toNumber(v) {
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  const s = String(v ?? "").trim();
  if (!NUMBER.test(s)) return null;
  const n = Number(s.replace(/[^\d.]/g, ""));
  return /^[-(]/.test(s) ? -n : n;
}

const show = (n) => String(Number(n.toPrecision(15)));

// Language models are poor at adding up long columns, so Stayember works the figures out
// itself. Only for tables long enough that this matters.
export function columnFigures(rows) {
  if (rows.length < 12) return "";
  const width = Math.min(200, rows[0].length);
  const lines = [];
  for (let c = 0; c < width; c++) {
    let count = 0;
    let filled = 0;
    let sum = 0;
    let min = Infinity;
    let max = -Infinity;
    for (let r = 1; r < rows.length; r++) {
      const v = rows[r][c];
      if (v == null || v === "") continue;
      filled++;
      const n = toNumber(v);
      if (n === null) continue;
      count++;
      sum += n;
      if (n < min) min = n;
      if (n > max) max = n;
    }
    if (count < 10 || count < filled * 0.8) continue;
    lines.push(`- ${String(rows[0][c] || `column ${c + 1}`).trim()}: ${count} numbers, sum ${show(sum)}, average ${show(sum / count)}, lowest ${show(min)}, highest ${show(max)}${count < filled ? ` (${filled - count} cells aren't numbers)` : ""}`);
  }
  if (!lines.length) return "";
  return `Exact figures Stayember calculated from all ${rows.length - 1} rows below the first row (any total rows in the table are counted too):\n${lines.join("\n")}`;
}
