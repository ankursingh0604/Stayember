// Word, PowerPoint, Excel, OpenDocument, EPUB and Apple iWork files.
import * as XLSX from "@e965/xlsx";
import WordExtractor from "word-extractor";
import { Unreadable, result, unescapeXml, htmlToText, tidy, openZip, columnFigures, MAX_TEXT } from "./util.js";

const IMAGE = /\.(png|jpe?g|gif|bmp|webp|tiff?)$/i;
const xml = (zip, name) => (zip.has(name) ? zip.get(name).read().toString("utf8") : "");
const byNumber = (a, b) => (Number(/(\d+)\D*$/.exec(a)?.[1]) || 0) - (Number(/(\d+)\D*$/.exec(b)?.[1]) || 0);
const names = (zip, re) => [...zip.keys()].filter((n) => re.test(n)).sort(byNumber);

function mediaImages(zip, re) {
  return names(zip, re)
    .filter((n) => IMAGE.test(n))
    .map((n) => ({ label: `picture ${n.split("/").pop()}`, get: () => zip.get(n).read() }));
}

// Relationship targets of a part, as full names inside the zip.
function rels(zip, part) {
  const dir = part.slice(0, part.lastIndexOf("/"));
  const out = new Map();
  for (const m of xml(zip, `${dir}/_rels/${part.slice(dir.length + 1)}.rels`).matchAll(/<Relationship\b([^>]*)>/g)) {
    const id = /\bId="([^"]+)"/.exec(m[1])?.[1];
    const target = /\bTarget="([^"]+)"/.exec(m[1])?.[1];
    if (!id || !target || /TargetMode="External"/.test(m[1])) continue;
    out.set(id, new URL(target, `http://x/${dir}/`).pathname.slice(1));
  }
  return out;
}

// The numbers behind a chart.
function chartText(x) {
  const values = (s) => [...s.matchAll(/<c:pt\b[^>]*>[\s\S]*?<c:v>([\s\S]*?)<\/c:v>/g)].map((m) => unescapeXml(m[1]));
  const part = (s, tag) => new RegExp(`<c:${tag}>([\\s\\S]*?)</c:${tag}>`).exec(s)?.[1] || "";
  const title = [...part(x, "title").matchAll(/<a:t>([\s\S]*?)<\/a:t>/g)].map((m) => unescapeXml(m[1])).join("");
  const series = [...x.matchAll(/<c:ser>([\s\S]*?)<\/c:ser>/g)].map(([, s]) => {
    const cat = values(part(s, "cat") || part(s, "xVal"));
    const val = values(part(s, "val") || part(s, "yVal"));
    return `${values(part(s, "tx")).join(" ") || "series"}: ${val.map((v, i) => (cat[i] ? `${cat[i]} = ${v}` : v)).join("; ")}`;
  });
  return series.length ? `[Chart${title ? `: ${title}` : ""}]\n${series.join("\n")}` : "";
}

// ------------------------------------------------------------------ Word
export function wordXml(x) {
  const out = [];
  let para = "";
  let inCell = 0;
  // Text boxes are stored twice; the Fallback copy is the duplicate.
  const clean = x.replace(/<mc:Fallback\b[\s\S]*?<\/mc:Fallback>/g, "");
  for (const m of clean.matchAll(/<w:t(?:\s[^>]*)?>([^<]*)<\/w:t>|<w:pStyle w:val="Heading(\d)"|<w:numPr>|<w:tab\/>|<w:(?:br|cr)\b[^>]*\/>|<w:(foot|end)noteReference\b[^>]*w:id="(\d+)"|<\/w:p>|<w:tc>|<w:tc |<\/w:tc>|<\/w:tr>/g)) {
    const tag = m[0];
    if (m[1] !== undefined) para += unescapeXml(m[1]);
    else if (m[2]) para = `${"#".repeat(Number(m[2]))} ${para}`;
    else if (tag === "<w:numPr>") para ||= "- ";
    else if (tag === "<w:tab/>") para += "\t";
    else if (m[3]) para += `[${m[3]}note ${m[4]}]`;
    else if (/^<w:(br|cr)/.test(tag)) para += "\n";
    else if (tag === "</w:p>") {
      out.push(para, inCell ? " " : "\n");
      para = "";
    } else if (tag.startsWith("<w:tc")) inCell++;
    else if (tag === "</w:tc>") (inCell = Math.max(0, inCell - 1)), out.push("\t");
    else if (tag === "</w:tr>") out.push("\n");
  }
  return tidy(out.join("") + para);
}

function noteList(x, kind) {
  return [...x.matchAll(new RegExp(`<w:${kind}\\b([^>]*)>([\\s\\S]*?)</w:${kind}>`, "g"))]
    .map(([, attrs, body]) => ({ id: /w:id="(-?\d+)"/.exec(attrs)?.[1], who: /w:author="([^"]*)"/.exec(attrs)?.[1], text: wordXml(body) }))
    .filter((n) => n.text);
}

function docx(zip) {
  const parts = [wordXml(xml(zip, "word/document.xml"))];
  const add = (title, text) => text && parts.push(`## ${title}\n${text}`);
  const uniq = (re) => [...new Set(names(zip, re).map((n) => wordXml(xml(zip, n))).filter(Boolean))].join("\n");
  add("Page headers", uniq(/^word\/header\d*\.xml$/));
  add("Page footers", uniq(/^word\/footer\d*\.xml$/));
  for (const [file, tag, title] of [["footnotes", "footnote", "Footnotes"], ["endnotes", "endnote", "Endnotes"], ["comments", "comment", "Comments"]]) {
    add(title, noteList(xml(zip, `word/${file}.xml`), tag).map((n) => `[${n.id}] ${n.who ? `${unescapeXml(n.who)}: ` : ""}${n.text}`).join("\n"));
  }
  add("Charts", names(zip, /^word\/charts\/chart\d+\.xml$/).map((n) => chartText(xml(zip, n))).filter(Boolean).join("\n\n"));
  const images = mediaImages(zip, /^word\/media\//);
  return result("Word document", { text: parts.filter(Boolean).join("\n\n"), images });
}

// ------------------------------------------------------------------ PowerPoint
function drawingText(x) {
  const out = [];
  for (const m of x.matchAll(/<a:t>([^<]*)<\/a:t>|<a:br\b[^>]*\/>|<\/a:p>|<\/a:tc>|<\/a:tr>/g)) {
    if (m[1] !== undefined) out.push(unescapeXml(m[1]));
    else out.push(m[0] === "</a:tc>" ? "\t" : "\n");
  }
  return tidy(out.join("").replace(/\n\t/g, "\t"));
}

function pptx(zip) {
  const map = rels(zip, "ppt/presentation.xml");
  let slides = [...xml(zip, "ppt/presentation.xml").matchAll(/<p:sldId\b[^>]*r:id="([^"]+)"/g)].map((m) => map.get(m[1])).filter((n) => zip.has(n));
  if (!slides.length) slides = names(zip, /^ppt\/slides\/slide\d+\.xml$/);
  const images = [];
  const seen = new Set();
  const text = slides.map((name, i) => {
    const body = xml(zip, name);
    const linked = [...rels(zip, name).values()];
    const parts = [`## Slide ${i + 1}${/<p:sld\b[^>]*show="0"/.test(body) ? " (hidden)" : ""}`, drawingText(body)];
    for (const l of linked) {
      if (/\/charts\/chart[^/]*\.xml$/.test(l)) parts.push(chartText(xml(zip, l)));
      if (/\/diagrams\/data[^/]*\.xml$/.test(l)) parts.push(drawingText(xml(zip, l)));
      if (/\/notesSlides\//.test(l)) {
        const notes = drawingText(xml(zip, l).replace(/<p:sp>(?:(?!<\/p:sp>)[\s\S])*?type="(?:sldNum|dt|ftr|hdr)"[\s\S]*?<\/p:sp>/g, ""));
        if (notes) parts.push(`Speaker notes: ${notes}`);
      }
      if (IMAGE.test(l) && zip.has(l) && !seen.has(l)) {
        seen.add(l);
        images.push({ label: `picture on slide ${i + 1}`, get: () => zip.get(l).read() });
      }
    }
    return parts.filter(Boolean).join("\n");
  });
  return result("PowerPoint presentation", { detail: `${slides.length} slides`, text: text.join("\n\n"), images });
}

// PowerPoint 97-2003: text sits in two record types inside one stream.
function ppt(cfb) {
  const stream = XLSX.CFB.find(cfb, "PowerPoint Document");
  const buf = Buffer.from(stream.content);
  const out = [];
  const walk = (start, end) => {
    let p = start;
    while (p + 8 <= end) {
      const container = (buf.readUInt16LE(p) & 0xf) === 0xf;
      const type = buf.readUInt16LE(p + 2);
      const len = buf.readUInt32LE(p + 4);
      const from = p + 8;
      const to = Math.min(end, from + len);
      if (type === 0x0fa0) out.push(buf.toString("utf16le", from, to));
      else if (type === 0x0fa8) out.push(buf.toString("latin1", from, to));
      else if (container && type !== 0x03f8 && type !== 0x0fc9) walk(from, to); // not the slide and handout masters
      p = from + len;
    }
  };
  walk(0, buf.length);
  const text = tidy(out.join("\n").replace(/[\r\v]/g, "\n").replace(/^\*$/gm, ""));
  if (!text) throw new Unreadable("no text could be found in this old PowerPoint file");
  return result("PowerPoint presentation (old format)", { text, notes: ["Pictures and charts in this old format were not read."], status: "partial" });
}

// ------------------------------------------------------------------ Excel and other sheets
function cellValue(c) {
  if (!c) return "";
  if (c.f && (c.t === "z" || c.v === undefined)) return `=${c.f} [no saved result]`;
  if (c.t === "z" || c.v === undefined) return "";
  if (c.t === "n") {
    const fmt = String(c.z || "");
    if (c.w && (XLSX.SSF.is_date(fmt) || fmt.includes("%"))) return c.w;
    return Number(c.v.toPrecision(15));
  }
  if (c.t === "e") return c.w || "#ERROR";
  if (c.t === "b") return c.v ? "TRUE" : "FALSE";
  if (c.t === "d") return c.w || c.v.toISOString();
  return String(c.v);
}
const csvCell = (v) => (/[",\n]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : String(v));

export function workbook(buf, kind = "Excel workbook") {
  let wb;
  try {
    wb = XLSX.read(buf, { type: "buffer", cellNF: true, cellFormula: true, sheetStubs: true, cellHTML: false, dense: true });
  } catch (e) {
    if (/password|encrypt/i.test(e.message)) throw new Unreadable("it is password protected");
    throw e;
  }
  const parts = [];
  let total = 0;
  let cut = false;
  let missing = 0;
  wb.SheetNames.forEach((name, i) => {
    const ws = wb.Sheets[name];
    const hidden = wb.Workbook?.Sheets?.[i]?.Hidden ? " (hidden sheet)" : "";
    const data = ws["!data"] || [];
    const rows = [];
    const formulas = [];
    for (let r = 0; r < data.length; r++) {
      const row = [];
      const cells = data[r] || [];
      for (let c = 0; c < cells.length; c++) {
        const v = cellValue(cells[c]);
        if (typeof v === "string" && v.endsWith("[no saved result]")) missing++;
        if (cells[c]?.f && formulas.length < 200) formulas.push(`${XLSX.utils.encode_cell({ r, c })}: =${cells[c].f}`);
        const note = cells[c]?.c?.length ? ` [comment: ${cells[c].c.map((x) => x.t).join(" ")}]` : "";
        row[c] = note ? `${v}${note}` : v;
      }
      while (row.length && (row.at(-1) === "" || row.at(-1) === undefined)) row.pop();
      rows.push(Array.from(row, (v) => v ?? ""));
    }
    while (rows.length && !rows.at(-1).length) rows.pop();
    const first = rows.findIndex((r) => r.length);
    const lines = [];
    for (let r = Math.max(0, first); r < rows.length; r++) {
      const line = `${r + 1}: ${rows[r].map(csvCell).join(",")}`;
      total += line.length;
      if (total > MAX_TEXT) {
        cut = true;
        break;
      }
      if (rows[r].length) lines.push(line);
    }
    parts.push(
      [
        `## Sheet "${name}"${hidden}: ${rows.length} rows`,
        first >= 0 ? columnFigures(rows.slice(first)) : "(empty)",
        lines.length ? `Rows (row number: values separated by commas):\n${lines.join("\n")}` : "",
        formulas.length ? `Formulas${formulas.length >= 200 ? " (first 200)" : ""}:\n${formulas.join("\n")}` : "",
      ]
        .filter(Boolean)
        .join("\n"),
    );
  });
  const notes = [];
  if (cut) notes.push("The workbook is very large, so only the first part was read.");
  if (missing) notes.push(`${missing} formula cells have no saved result in the file, so their values are unknown. Open and save it in Excel to store them.`);
  return result(kind, { detail: `${wb.SheetNames.length} sheet${wb.SheetNames.length === 1 ? "" : "s"}`, text: parts.join("\n\n"), notes, status: cut ? "partial" : "read" });
}

function xlsx(buf, zip) {
  const r = workbook(buf);
  const charts = names(zip, /^xl\/charts\/chart\d+\.xml$/).map((n) => chartText(xml(zip, n))).filter(Boolean);
  if (charts.length) r.text += `\n\n## Charts\n${charts.join("\n\n")}`;
  r.images = mediaImages(zip, /^xl\/media\//);
  return r;
}

// ------------------------------------------------------------------ OpenDocument, EPUB, iWork
function openDocument(zip, type) {
  const body = xml(zip, "content.xml")
    .replace(/<text:h\b[^>]*outline-level="(\d)"[^>]*>/g, (_, n) => `\n${"#".repeat(Number(n))} `)
    .replace(/<draw:page(?=[\s>])[^>]*>/g, "\n\n## Slide\n")
    .replace(/<presentation:notes\b[^>]*>/g, "\nSpeaker notes: ")
    .replace(/<text:list-item\b[^>]*>/g, "- ")
    .replace(/<text:tab\b[^>]*>/g, "\t")
    .replace(/<text:s\b[^>]*>/g, " ")
    .replace(/<\/table:table-cell>/g, "\t")
    .replace(/<text:line-break\b[^>]*>|<\/text:[ph]>|<\/table:table-row>/g, "\n")
    .replace(/<[^>]+>/g, "");
  return result(type, { text: tidy(unescapeXml(body).replace(/\n+\t/g, "\t")), images: mediaImages(zip, /^Pictures\//) });
}

function epub(zip) {
  const opfName = /full-path="([^"]+)"/.exec(xml(zip, "META-INF/container.xml"))?.[1];
  const opf = xml(zip, opfName);
  const items = new Map();
  for (const m of opf.matchAll(/<(?:opf:)?item\b([^>]*)>/g)) items.set(/\bid="([^"]+)"/.exec(m[1])?.[1], /\bhref="([^"]+)"/.exec(m[1])?.[1]);
  let order = [...opf.matchAll(/<(?:opf:)?itemref\b[^>]*idref="([^"]+)"/g)]
    .map((m) => items.get(m[1]))
    .filter(Boolean)
    .map((h) => decodeURIComponent(new URL(h, `http://x/${opfName}`).pathname.slice(1)));
  if (!order.length) order = names(zip, /\.x?html?$/i);
  const text = order.map((n) => htmlToText(xml(zip, n))).filter(Boolean);
  return result("E-book (EPUB)", { detail: `${text.length} sections`, text: text.join("\n\n") });
}

function iwork(zip, buf, name) {
  if (/\.numbers$/i.test(name)) return workbook(buf, "Apple Numbers spreadsheet");
  const pdf = names(zip, /preview\.pdf$/i)[0];
  if (pdf) return { redirect: { name: "Preview.pdf", buf: zip.get(pdf).read() }, kind: "Apple iWork document" };
  const preview = names(zip, /^preview\.jpe?g$/i)[0];
  if (!preview) throw new Unreadable("it is an Apple Pages or Keynote file with no preview inside. Export it as PDF or Word and attach that");
  return {
    redirect: { name: "preview.jpg", buf: zip.get(preview).read() },
    kind: "Apple Pages or Keynote document",
    note: "Only the first-page preview could be read. Export the document as PDF or Word and attach that to have all of it read.",
  };
}

// Returns null when the zip isn't one of these formats (then it's an ordinary archive).
export function fromZip(buf, name) {
  let zip;
  try {
    zip = openZip(buf);
  } catch {
    return null;
  }
  if (zip.has("word/document.xml")) return docx(zip);
  if (zip.has("ppt/presentation.xml")) return pptx(zip);
  if (zip.has("xl/workbook.xml")) return xlsx(buf, zip);
  if (zip.has("xl/workbook.bin")) return workbook(buf);
  const mime = xml(zip, "mimetype");
  if (/epub/.test(mime)) return epub(zip);
  if (/opendocument\.spreadsheet/.test(mime)) return workbook(buf, "OpenDocument spreadsheet");
  if (/opendocument\.presentation/.test(mime)) return openDocument(zip, "OpenDocument presentation");
  if (/opendocument/.test(mime)) return openDocument(zip, "OpenDocument text");
  if (zip.has("Index/Document.iwa") || zip.has("Index.zip")) return iwork(zip, buf, name);
  return null;
}

// Old Office files, Outlook messages and password-protected new Office files share one container.
export async function fromOle(buf, name) {
  const cfb = XLSX.CFB.read(buf, { type: "buffer" });
  const has = (n) => !!XLSX.CFB.find(cfb, n);
  if (has("EncryptedPackage")) throw new Unreadable("it is password protected. Remove the password in Office and attach it again");
  if (has("PowerPoint Document")) return ppt(cfb);
  if (has("Workbook") || has("Book")) return workbook(buf);
  if (has("WordDocument")) {
    const doc = await new WordExtractor().extract(buf);
    const extra = [["Page headers", doc.getHeaders({ includeFooters: false })], ["Page footers", doc.getFooters()], ["Footnotes", doc.getFootnotes()], ["Endnotes", doc.getEndnotes()], ["Comments", doc.getAnnotations()], ["Text boxes", doc.getTextboxes()]];
    const text = [doc.getBody(), ...extra.filter(([, t]) => t?.trim()).map(([h, t]) => `## ${h}\n${[...new Set(t.split("\n"))].join("\n").trim()}`)].join("\n\n");
    return result("Word document (old format)", { text: tidy(text), status: "partial", notes: ["Any pictures in this old format were not read."] });
  }
  if (has("__properties_version1.0")) return { msg: true };
  return null;
}

export function rtf(src) {
  if (/\\\*?\\?(password|encrypt)/.test(src.slice(0, 200))) throw new Unreadable("it is password protected");
  const skip = /^(fonttbl|colortbl|stylesheet|info|pict|object|themedata|datastore|latentstyles|listtable|listoverridetable|rsidtbl|generator|xmlnstbl|fldinst|filetbl)$/;
  const dec = new TextDecoder("windows-1252");
  const out = [];
  const stack = [];
  let ignore = false;
  let uc = 1;
  let drop = 0;
  const put = (s) => {
    if (ignore) return;
    if (drop > 0) drop--;
    else out.push(s);
  };
  for (const m of src.matchAll(/\\([a-z]+)(-?\d+)? ?|\\'([0-9a-f]{2})|\\([^a-z])|([{}])|[\r\n]+|([^\\{}\r\n])/gi)) {
    if (m[5] === "{") stack.push([ignore, uc]);
    else if (m[5] === "}") [ignore, uc] = stack.pop() || [false, 1];
    else if (m[1]) {
      const w = m[1];
      if (skip.test(w)) ignore = true;
      else if (ignore) continue;
      else if (w === "uc") uc = Number(m[2]);
      else if (w === "u") {
        out.push(String.fromCharCode((Number(m[2]) + 65536) % 65536));
        drop = uc;
      } else if (w === "par" || w === "line" || w === "row" || w === "sect" || w === "page") out.push("\n");
      else if (w === "tab" || w === "cell") out.push("\t");
      else if (w === "emdash") out.push("—");
      else if (w === "endash") out.push("–");
      else if (w === "bullet") out.push("•");
      else if (/^[lr]dblquote$/.test(w)) out.push('"');
      else if (/^[lr]quote$/.test(w)) out.push("'");
    } else if (m[3]) put(dec.decode(Uint8Array.of(parseInt(m[3], 16))));
    else if (m[4] === "*") ignore = true;
    else if (m[4]) put(m[4] === "~" ? " " : m[4] === "-" || m[4] === "_" ? "" : m[4]);
    else if (m[6]) put(m[6]);
  }
  // Pictures are stored as hex text. PNG and JPEG are the ones other programs can read too.
  const images = [];
  let other = 0;
  for (const m of src.matchAll(/\\pict\b/g)) {
    if (/\{\\nonshppict\s*\{?$/.test(src.slice(Math.max(0, m.index - 20), m.index))) continue; // a second copy for old programs
    const p = /^[^]{0,4000}?\\(png|jpeg)blip\b[^{}]*?[\s}]([0-9a-f\s]{200,})/i.exec(src.slice(m.index, src.indexOf("\\pict", m.index + 5) >>> 0));
    if (p) images.push({ label: `picture ${images.length + 1}.${p[1] === "png" ? "png" : "jpg"}`, get: () => Buffer.from(p[2].replace(/\s+/g, ""), "hex") });
    else other++;
  }
  return result("Rich text document", { text: tidy(out.join("")), images, ...(other ? { status: "partial", notes: [`${other} picture${other === 1 ? "" : "s"} inside the document could not be read.`] } : {}) });
}
