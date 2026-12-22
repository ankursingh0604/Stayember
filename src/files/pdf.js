// PDFs: text, filled-in form fields and comments, with OCR for scanned pages.
import { createRequire } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { createCanvas } from "@napi-rs/canvas";
import { Unreadable, result, MAX_TEXT } from "./util.js";
import { readText, viewJpeg } from "./image.js";

const root = path.dirname(createRequire(import.meta.url).resolve("pdfjs-dist/package.json"));
const folder = (name) => pathToFileURL(path.join(root, name)).href + "/";
const MAX_OCR = 300;
const MAX_VIEWS = 12;

function pageText(items) {
  let out = "";
  let last = null;
  for (const it of items) {
    if (it.str === undefined) continue;
    const [, , , , x, y] = it.transform;
    const h = it.height || last?.h || 10;
    if (last && Math.abs(y - last.y) > h * 0.5) {
      if (!out.endsWith("\n")) out += "\n";
      if (last.y - y > h * 2) out += "\n";
    } else if (last && x - last.end > h * 0.2 && !/\s$/.test(out)) out += x - last.end > h * 1.5 ? "\t" : " ";
    out += it.str;
    if (it.hasEOL && !out.endsWith("\n")) out += "\n";
    if (it.str.trim()) last = { y, h, end: x + it.width };
  }
  return out.replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
}

// Some PDFs carry a text layer that is only gibberish (fonts without a letter table).
const garbled = (s) => (s.match(/[\uE000-\uF8FF\uFFFD\u0000-\u0008]/g) || []).length > s.length * 0.1;

export async function readPdf(buf, { progress }) {
  const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
  let doc;
  let task;
  try {
    task = pdfjs.getDocument({
      data: new Uint8Array(buf),
      verbosity: 0,
      isEvalSupported: false,
      standardFontDataUrl: folder("standard_fonts"),
      cMapUrl: folder("cmaps"),
      cMapPacked: true,
      wasmUrl: folder("wasm"),
    });
    doc = await task.promise;
  } catch (e) {
    if (e.name === "PasswordException") throw new Unreadable("it is password protected. Remove the password and attach it again");
    throw new Unreadable(`the PDF is damaged (${e.message})`);
  }
  const out = result("PDF", { detail: `${doc.numPages} page${doc.numPages === 1 ? "" : "s"}` });
  const parts = [];
  const failed = [];
  let scanned = 0;
  let total = 0;
  const picturesAt = new Set([pdfjs.OPS.paintImageXObject, pdfjs.OPS.paintInlineImageXObject, pdfjs.OPS.paintImageMaskXObject]);
  for (let n = 1; n <= doc.numPages; n++) {
    progress?.(`Reading page ${n} of ${doc.numPages}`);
    try {
      const page = await doc.getPage(n);
      let text = pageText((await page.getTextContent()).items);
      const thin = text.replace(/\s/g, "").length < 40 || garbled(text);
      const hasPicture = (thin || out.images.length < MAX_VIEWS) && (await page.getOperatorList()).fnArray.some((f) => picturesAt.has(f));
      const needsOcr = garbled(text) || (thin && hasPicture);
      if (needsOcr || (hasPicture && out.images.length < MAX_VIEWS)) {
        const base = page.getViewport({ scale: 1 });
        const viewport = page.getViewport({ scale: Math.min(4, (needsOcr ? 2400 : 1568) / Math.max(base.width, base.height)) });
        const canvas = createCanvas(Math.ceil(viewport.width), Math.ceil(viewport.height));
        await page.render({ canvas, canvasContext: canvas.getContext("2d"), viewport }).promise;
        if (out.images.length < MAX_VIEWS) out.images.push({ label: `page ${n}`, buf: viewJpeg(canvas) });
        if (needsOcr) {
          if (scanned < MAX_OCR) {
            scanned++;
            const r = await readText(canvas);
            text = r.text ? `(scanned page, read by OCR, ${r.confidence}% certain, may contain mistakes)\n${r.text}` : text && !garbled(text) ? text : "(a picture with no readable text)";
          } else {
            failed.push(n);
            text = "(scanned page, not read)";
          }
        }
      }
      const extra = [];
      for (const a of await page.getAnnotations()) {
        const value = Array.isArray(a.fieldValue) ? a.fieldValue.join(", ") : a.fieldValue;
        if (a.fieldName && value && value !== "Off") extra.push(`Form field "${a.alternativeText || a.fieldName}": ${value}`);
        else if (a.subtype !== "Link" && a.subtype !== "Widget" && a.contentsObj?.str) extra.push(`Comment: ${a.contentsObj.str}`);
      }
      const block = `## Page ${n}\n${[text, ...extra].filter(Boolean).join("\n") || "(no text on this page)"}`;
      total += block.length;
      if (total > MAX_TEXT) {
        out.status = "partial";
        out.notes.push(`Only the first ${n - 1} of ${doc.numPages} pages were read, because the PDF is very long.`);
        break;
      }
      parts.push(block);
      page.cleanup();
    } catch (e) {
      failed.push(n);
      parts.push(`## Page ${n}\n(this page could not be read)`);
    }
  }
  if (failed.length) (out.status = "partial"), out.notes.push(`These pages could not be read: ${failed.slice(0, 30).join(", ")}${failed.length > 30 ? "…" : ""}.`);
  if (scanned) out.notes.push(`${scanned} scanned page${scanned === 1 ? " was" : "s were"} read with OCR, which can make mistakes.`);
  out.text = parts.join("\n\n");
  await task.destroy();
  return out;
}
