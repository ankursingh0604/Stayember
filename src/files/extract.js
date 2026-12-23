// Turns any file into text (plus pictures for models that can see). The type is worked
// out from the file's contents first and its name second. A file that can't be read is
// reported as such: nothing here guesses.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { Unreadable, result, decodeText, htmlToText, tidy, size, parseCsv, columnFigures, MAX_TEXT } from "./util.js";
import { fromZip, fromOle, rtf } from "./office.js";
import { readImage } from "./image.js";
import { readMedia } from "./media.js";
import { listArchive, unpack } from "./archive.js";

export { closeOcr } from "./image.js";
export { Unreadable };

const MEDIA = /\.(mp3|m4a|m4b|aac|wav|ogg|oga|opus|flac|wma|amr|aiff?|ac3|mka|3gp|mp4|m4v|mov|mkv|webm|avi|wmv|flv|mpe?g|ts|mts|m2ts|vob|ogv)$/i;
const ARCHIVE = /\.(zip|7z|rar|tar|tgz|gz|bz2|tbz2?|xz|txz|zst|lzma|lzh|arj|cab|iso|jar|apk|xpi|whl|deb|rpm|cpio|wim|dmg|z)$/i;
const PICTURE = /\.(png|jpe?g|jfif|gif|bmp|webp|tiff?|heic|heif|avif|ico|psd|tga|jp2|j2k|dds|pcx|ppm|pgm|pbm|exr|hdr|qoi)$/i;
const MAX_BYTES = 700 * 2 ** 20; // most that is loaded into memory at once
const SKIP_DIRS = ["node_modules", ".git", "__pycache__", ".venv", "__MACOSX", ".DS_Store"];
const LIMIT = { files: 500, bytes: 600 * 2 ** 20, images: 20, media: 5, scans: 40 };

function sniff(h, name) {
  const s = h.toString("latin1");
  if (s.slice(0, 1024).includes("%PDF-")) return "pdf";
  if (/^PK(\x03\x04|\x05\x06)/.test(s)) return "zip";
  if (s.startsWith("\xD0\xCF\x11\xE0")) return "ole";
  if (s.startsWith("{\\rtf")) return "rtf";
  if (s.startsWith("SQLite format 3\0")) return "sqlite";
  if (s.startsWith("PAR1")) return "parquet";
  if (/^(\x89PNG|\xFF\xD8\xFF|GIF8|II\*\0|MM\0\*|8BPS)/.test(s) || /^RIFF....WEBP/s.test(s) || /^....ftyp(hei|hev|mif|msf|avi[fs])/s.test(s) || s.startsWith("\0\0\0\x0CjP  ")) return "picture";
  if (/^BM/.test(s) && /\.(bmp|dib)$/i.test(name)) return "picture";
  if (/^(ID3|OggS|fLaC|\x1A\x45\xDF\xA3|#!AMR|FLV\x01|\x30\x26\xB2\x75)/.test(s) || /^RIFF....(WAVE|AVI )/s.test(s) || /^....ftyp/s.test(s) || /^FORM....AIF/s.test(s)) return "media";
  if (/^(7z\xBC\xAF|Rar!|\x1F\x8B|BZh|\xFD7zXZ|\x28\xB5\x2F\xFD|MSCF|\xED\xAB\xEE\xDB)/.test(s) || s.slice(257, 262) === "ustar" || (s.startsWith("!<arch>") && /\.deb$/i.test(name))) return "archive";
  return null;
}

// ------------------------------------------------------------------ text-based files
function textFile(text, name) {
  const ext = path.extname(name).toLowerCase();
  const out = result("Text", { text: text.replace(/\r\n?/g, "\n") });
  if (ext === ".ipynb") {
    try {
      const nb = JSON.parse(text);
      const src = (s) => (Array.isArray(s) ? s.join("") : String(s ?? ""));
      let pictures = 0;
      out.text = nb.cells
        .map((c, i) => {
          const outputs = (c.outputs || []).map((o) => {
            if (Object.keys(o.data || {}).some((k) => k.startsWith("image/"))) pictures++;
            return src(o.text) || src(o.data?.["text/plain"]) || (o.ename ? `${o.ename}: ${o.evalue}` : "");
          });
          return `## Cell ${i + 1} (${c.cell_type})\n${src(c.source)}${outputs.some(Boolean) ? `\nOutput:\n${outputs.filter(Boolean).join("\n")}` : ""}`;
        })
        .join("\n\n");
      out.kind = "Jupyter notebook";
      if (pictures) (out.status = "partial"), out.notes.push(`${pictures} chart or picture output${pictures === 1 ? "" : "s"} in the notebook ${pictures === 1 ? "was" : "were"} not read.`);
    } catch {}
  } else if (ext === ".csv" || ext === ".tsv") {
    const first = text.slice(0, text.indexOf("\n") >>> 0);
    const sep = ext === ".tsv" ? "\t" : [",", ";", "\t", "|"].reduce((a, b) => (first.split(b).length > first.split(a).length ? b : a));
    const rows = text.length < 100_000_000 ? parseCsv(text, sep).filter((r) => r.length > 1 || r[0]) : [];
    out.kind = "Table (CSV)";
    out.detail = `${rows.length} rows`;
    const figures = rows.length ? columnFigures(rows) : "";
    if (figures) out.text = `${figures}\n\n${out.text}`;
  } else if (/^\.(x?html?|xhtml)$/.test(ext)) out.kind = "Web page";
  else if (/^\.(js|mjs|ts|tsx|jsx|py|java|c|h|cpp|cs|go|rs|rb|php|swift|kt|sh|ps1|bat|cmd|sql|css|vue|lua|r)$/.test(ext)) out.kind = "Code";
  if (!out.text.trim()) out.notes.push("The file is empty.");
  // Embedded pictures (data: addresses) are long runs of letters no model can use.
  out.text = out.text.replace(/(data:[\w/+.-]+;base64,)[A-Za-z0-9+/=]{400,}/g, "$1[embedded data left out]");
  return out;
}

async function attachmentsOf(list, ctx, out) {
  for (const a of list) {
    const r = await child(a.name || "attachment", a.buf, ctx);
    out.text += `\n\n=== Attachment: ${a.name || "unnamed"} (${describe(r)}) ===\n${r.text}`;
    out.images.push(...r.images.map((i) => ({ ...i, label: `${a.name}: ${i.label}` })));
    if (r.status !== "read") out.status = "partial";
    out.notes.push(...r.notes.map((n) => `${a.name}: ${n}`));
  }
  return out;
}

async function email(buf, ctx) {
  const PostalMime = (await import("postal-mime")).default;
  const m = await PostalMime.parse(buf);
  const who = (a) => (a ? [a].flat().map((x) => (x.group ? `${x.name}: ${x.group.map((g) => g.address).join(", ")}` : x.name ? `${x.name} <${x.address}>` : x.address)).join(", ") : "");
  const head = [["From", who(m.from)], ["To", who(m.to)], ["Cc", who(m.cc)], ["Bcc", who(m.bcc)], ["Date", m.date], ["Subject", m.subject]].filter(([, v]) => v).map(([k, v]) => `${k}: ${v}`);
  const out = result("Email", { detail: m.subject || "", text: `${head.join("\n")}\n\n${tidy(m.text || htmlToText(m.html || ""))}` });
  return attachmentsOf(m.attachments.map((a) => ({ name: a.filename, buf: typeof a.content === "string" ? Buffer.from(a.content) : Buffer.from(a.content) })), ctx, out);
}

async function outlook(buf, ctx) {
  const mod = await import("@kenjiuno/msgreader");
  const Reader = mod.default?.default || mod.default;
  const reader = new Reader(new Uint8Array(buf).buffer);
  const m = reader.getFileData();
  const people = (t) => (m.recipients || []).filter((r) => (r.recipType || "to") === t).map((r) => `${r.name || ""} <${r.smtpAddress || r.email || ""}>`).join(", ");
  const head = [["From", `${m.senderName || ""} <${m.senderSmtpAddress || m.senderEmail || ""}>`], ["To", people("to")], ["Cc", people("cc")], ["Date", m.messageDeliveryTime || m.clientSubmitTime], ["Subject", m.subject]].filter(([, v]) => v).map(([k, v]) => `${k}: ${v}`);
  const body = m.body || (m.bodyHtml ? htmlToText(m.bodyHtml) : m.html ? htmlToText(Buffer.from(m.html).toString("utf8")) : "");
  const out = result("Outlook email", { detail: m.subject || "", text: `${head.join("\n")}\n\n${tidy(body)}` });
  if (!body) (out.status = "partial"), out.notes.push("The message body is stored in a form Stayember can't read.");
  return attachmentsOf((m.attachments || []).filter((a) => !a.innerMsgContent).map((a) => {
    const f = reader.getAttachment(a);
    return { name: f.fileName, buf: Buffer.from(f.content) };
  }), ctx, out);
}

// ------------------------------------------------------------------ data files
async function sqlite(file) {
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(file, { readOnly: true });
  const parts = [];
  let left = MAX_TEXT;
  const cut = [];
  const q = (n) => `"${n.replace(/"/g, '""')}"`;
  const cell = (v) => (v instanceof Uint8Array ? `[${v.length} bytes]` : v === null ? "NULL" : String(v));
  const tables = db.prepare("SELECT name, type, sql FROM sqlite_master WHERE type IN ('table','view') AND name NOT LIKE 'sqlite_%'").all();
  for (const t of tables) {
    const rows = [];
    let count = "?";
    try {
      count = db.prepare(`SELECT count(*) n FROM ${q(t.name)}`).get().n;
      const stmt = db.prepare(`SELECT * FROM ${q(t.name)}`);
      stmt.setReadBigInts(true);
      for (const r of stmt.iterate()) {
        if (!rows.length) rows.push(Object.keys(r));
        const line = Object.values(r).map(cell);
        left -= line.join(",").length;
        if (left < 0) {
          cut.push(t.name);
          break;
        }
        rows.push(line);
      }
    } catch (e) {
      cut.push(t.name);
    }
    parts.push([`## ${t.type} ${t.name}: ${count} rows`, t.sql, cut.includes(t.name) ? "" : columnFigures(rows), rows.map((r) => r.join(" | ")).join("\n")].filter(Boolean).join("\n"));
  }
  db.close();
  return result("SQLite database", { detail: `${tables.length} tables`, text: parts.join("\n\n"), status: cut.length ? "partial" : "read", notes: cut.length ? [`Not every row was read in: ${cut.join(", ")}.`] : [] });
}

async function parquet(buf) {
  const { parquetReadObjects, parquetMetadata } = await import("hyparquet");
  const { compressors } = await import("hyparquet-compressors");
  const file = new Uint8Array(buf).buffer;
  const total = Number(parquetMetadata(file).num_rows);
  const objects = await parquetReadObjects({ file, compressors, rowEnd: Math.min(total, 100_000) });
  const show = (v) => (v == null ? "" : typeof v === "object" ? (v instanceof Date ? v.toISOString() : JSON.stringify(v, (_, x) => (typeof x === "bigint" ? String(x) : x))) : String(v));
  const rows = objects.length ? [Object.keys(objects[0]), ...objects.map((o) => Object.values(o).map(show))] : [];
  const partial = total > objects.length;
  return result("Parquet table", { detail: `${total} rows`, text: [partial ? "" : columnFigures(rows), rows.map((r) => r.join(" | ")).join("\n")].filter(Boolean).join("\n\n"), status: partial ? "partial" : "read", notes: partial ? [`Only the first ${objects.length} of ${total} rows were read.`] : [] });
}

// A program or unknown format: report the facts, and be clear that this isn't its content.
function binary(buf, name, bytes) {
  const found = [];
  let n = 0;
  for (const m of buf.subarray(0, 50 * 2 ** 20).toString("latin1").matchAll(/[\x20-\x7e]{6,}|(?:[\x20-\x7e]\0){6,}/g)) {
    const s = m[0].replace(/\0/g, "");
    if (!/[A-Za-z]{4}/.test(s)) continue;
    found.push(s.slice(0, 300));
    n += s.length;
    if (n > 30_000) break;
  }
  const h = buf.toString("latin1", 0, 4);
  const kind = h.startsWith("MZ") ? "Windows program" : h === "\x7fELF" ? "Linux program" : /^(wOFF|wOF2|OTTO|\0\x01\0\0)/.test(h) ? "Font" : "Unknown binary file";
  return result(kind, {
    status: "unreadable",
    text: `Size: ${size(bytes)}\nFirst bytes: ${buf.subarray(0, 16).toString("hex")}${found.length ? `\n\nPieces of readable text found inside (fragments only, not the file's real content):\n${found.join("\n")}` : ""}`,
    notes: [`This is a ${kind === "Unknown binary file" ? "binary format Stayember doesn't know (or an encrypted file)" : kind.replace(/^(Font)$/, "font file")}, so its contents can't be read as a document.`],
  });
}

// ------------------------------------------------------------------ archives
async function archive(file, name, ctx) {
  ctx.progress?.("Opening the archive");
  const entries = await listArchive(file);
  // .tar.gz and friends hold a single .tar: open that directly.
  const single = entries.length <= 1 && !/\.(zip|7z|rar|iso|cab|jar|apk)$/i.test(name);
  const total = entries.reduce((n, e) => n + e.size, 0);
  if (entries.length && entries.every((e) => e.encrypted)) throw new Unreadable("the archive is password protected. Unpack it and attach the files inside");
  if (total > LIMIT.bytes) {
    return result("Archive", {
      detail: `${entries.length} files, ${size(total)}`,
      status: "partial",
      text: `Files inside:\n${entries.slice(0, 5000).map((e) => `${e.name} (${size(e.size)})`).join("\n")}`,
      notes: [`The archive holds ${size(total)}, too much to unpack at once, so only the list of files was read. Attach the files you need by themselves.`],
    });
  }
  if (single) {
    let inner = null;
    await unpack(file, [], async (n, buf) => (inner = { n, buf }));
    if (!inner) throw new Unreadable("the archive is damaged or empty");
    const innerName = path.basename(inner.n) || name.replace(/\.[^.]+$/, "");
    const r = await child(/\.t(gz|bz2?|xz)$/i.test(name) && !/\.tar$/i.test(innerName) ? `${innerName}.tar` : innerName, inner.buf, { ...ctx, depth: ctx.depth + (sniff(inner.buf.subarray(0, 4096), innerName) === "archive" ? 0 : 1), wraps: (ctx.wraps || 0) + 1 });
    return r;
  }
  const texts = [];
  const unread = [];
  const caveats = [];
  const images = [];
  const skipped = entries.filter((e) => e.name.split("/").some((p) => SKIP_DIRS.includes(p)));
  let done = 0;
  const want = entries.length - skipped.length;
  const code = await unpack(file, SKIP_DIRS, async (n, buf) => {
    done++;
    ctx.progress?.(`Reading ${done} of ${want}: ${path.basename(n)}`);
    if (ctx.budget.files <= 0 || ctx.budget.chars <= 0) return void unread.push(`${n}: not read, the archive has too many files`);
    ctx.budget.files--;
    const r = await child(n, buf, ctx);
    if (r.status === "unreadable") unread.push(`${n}: ${(r.notes[0] || "couldn't be read").replace(/\.$/, "")}`);
    else {
      const text = r.text.slice(0, Math.max(0, ctx.budget.chars));
      ctx.budget.chars -= text.length;
      if (text.length < r.text.length) unread.push(`${n}: only the first part was read`);
      (r.status === "partial" ? unread : caveats).push(...r.notes.map((x) => `${n}: ${x.replace(/\.$/, "")}`));
      texts.push(`=== ${n} (${describe(r)}) ===\n${text}`);
      images.push(...r.images.map((i) => ({ ...i, label: `${n}: ${i.label}` })));
    }
  });
  const locked = entries.filter((e) => e.encrypted).length;
  if (locked) unread.push(`${locked} password-protected files`);
  if (code) unread.push("part of the archive is damaged");
  const notes = [];
  if (skipped.length) notes.push(`${skipped.length} file${skipped.length === 1 ? "" : "s"} in ${SKIP_DIRS.slice(0, 4).join(", ")} and similar folders left out.`);
  if (unread.length) notes.push(`Not fully read (${unread.length}): ${unread.slice(0, 20).join("; ")}${unread.length > 20 ? "; and more (listed in the text)" : ""}.`);
  if (caveats.length) notes.push(`Good to know: ${caveats.slice(0, 10).join("; ")}.`);
  const listed = entries.filter((e) => !skipped.includes(e));
  const text = [
    `Files inside (${listed.length}):\n${listed.slice(0, 5000).map((e) => `${e.name} (${size(e.size)})`).join("\n")}`,
    ...texts,
    unread.length > 20 ? `Files not fully read:\n${unread.join("\n")}` : "",
  ];
  return result("Archive", { detail: `${entries.length} files`, text: text.filter(Boolean).join("\n\n"), images, notes, status: unread.length ? "partial" : "read" });
}

// ------------------------------------------------------------------ entry points
export const describe = (r) => [r.kind, r.detail].filter(Boolean).join(", ");

// A file found inside another one. Its failure never stops the outer file.
async function child(name, buf, ctx) {
  if (ctx.depth >= 4 || (ctx.wraps || 0) > 3) return result("Archive", { status: "unreadable", notes: ["archives nested this deep aren't opened"] });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "stayember-in-"));
  const file = path.join(dir, `f${/\.\w{1,8}$/.exec(name)?.[0] || ""}`);
  try {
    fs.writeFileSync(file, buf);
    return await extract(file, path.basename(name), { ...ctx, depth: ctx.depth + 1, inside: true });
  } catch (e) {
    return result("File", { status: "unreadable", notes: [e instanceof Unreadable ? e.message : `it couldn't be read (${e.message})`] });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// Pictures inside documents become pictures for the model, with their text read by OCR.
async function embedded(r, ctx) {
  const found = r.images.filter((i) => i.get);
  if (!found.length) return r;
  r.images = [];
  const seen = new Set();
  const texts = [];
  let missed = 0;
  for (const [n, p] of found.entries()) {
    try {
      const buf = p.get();
      const hash = crypto.createHash("sha1").update(buf).digest("hex");
      if (seen.has(hash) || buf.length < 1500) continue; // repeats, bullets and lines
      seen.add(hash);
      if (ctx.budget.scans-- <= 0) {
        missed++;
        continue;
      }
      ctx.progress?.(`Reading picture ${n + 1} of ${found.length}`);
      const pic = await readImage(buf, { ext: path.extname(p.label), label: p.label });
      r.images.push(...pic.images);
      if (!pic.text.startsWith("No readable text")) texts.push(`[${p.label}] ${pic.text}`);
    } catch {
      missed++;
    }
  }
  if (texts.length) r.text += `\n\n## Pictures in the document\n${texts.join("\n\n")}`;
  if (missed) (r.status = "partial"), r.notes.push(`${missed} picture${missed === 1 ? "" : "s"} inside the document could not be read.`);
  return r;
}

export function context(progress) {
  return { depth: 0, progress, budget: { files: LIMIT.files, chars: MAX_TEXT, media: LIMIT.media, scans: LIMIT.scans } };
}

export async function extract(file, name, ctx = context()) {
  const bytes = fs.statSync(file).size;
  if (!bytes) return result("Empty file", { notes: ["The file is empty (0 bytes)."] });
  const fd = fs.openSync(file, "r");
  const head = Buffer.alloc(Math.min(bytes, 4096));
  fs.readSync(fd, head, 0, head.length, 0);
  fs.closeSync(fd);
  const ext = path.extname(name).toLowerCase();
  let type = sniff(head, name);

  if (type === "sqlite") return sqlite(file);
  const mediaByName = !type && MEDIA.test(name) && decodeText(head) === null;
  if (type === "media" || mediaByName) {
    if (ctx.inside && ctx.budget.media-- <= 0) throw new Unreadable(`only ${LIMIT.media} recordings are read from one archive`);
    return readMedia(file, ctx);
  }
  if (type === "archive") return archive(file, name, ctx);
  if (bytes > MAX_BYTES) {
    if (type === "zip") return archive(file, name, ctx);
    throw new Unreadable(`it is ${size(bytes)}; Stayember can read documents up to ${size(MAX_BYTES)}`);
  }

  const buf = fs.readFileSync(file);
  if (type === "zip") {
    const r = fromZip(buf, name);
    if (!r) return archive(file, name, ctx);
    if (!r.redirect) return embedded(r, ctx);
    const inner = await child(r.redirect.name, r.redirect.buf, ctx);
    if (r.note) (inner.status = "partial"), inner.notes.unshift(r.note);
    return { ...inner, kind: r.kind };
  }
  if (type === "ole") {
    const r = await fromOle(buf, name);
    if (r?.msg) return outlook(buf, ctx);
    return r || binary(buf, name, bytes);
  }
  if (type === "pdf") return (await import("./pdf.js")).readPdf(buf, ctx);
  if (type === "rtf") return embedded(rtf(buf.toString("latin1")), ctx);
  if (type === "parquet") return parquet(buf);
  if (type === "picture") return readImage(buf, { ext, progress: ctx.progress });

  const text = decodeText(buf);
  if (text !== null) {
    if (/\.(eml|emlx|mht|mhtml)$/.test(ext)) return email(buf, ctx);
    const out = textFile(text, name);
    if (ext === ".svg" || /^\s*(<\?xml[^>]*>\s*)?(<!--[\s\S]*?-->\s*)?<svg\b/.test(text.slice(0, 2000))) {
      out.kind = "SVG drawing";
      try {
        const { decode, viewJpeg } = await import("./image.js");
        out.images.push({ label: "drawing", buf: viewJpeg((await decode(buf, ".svg"))[0]) });
      } catch {}
    }
    if (out.text.length > MAX_TEXT) {
      out.notes.push(`Only the first ${MAX_TEXT.toLocaleString("en")} of ${out.text.length.toLocaleString("en")} characters were read.`);
      out.text = out.text.slice(0, MAX_TEXT);
      out.status = "partial";
    }
    return out;
  }
  if (PICTURE.test(name)) return readImage(buf, { ext, progress: ctx.progress });
  if (ARCHIVE.test(name)) return archive(file, name, ctx);
  return binary(buf, name, bytes);
}
