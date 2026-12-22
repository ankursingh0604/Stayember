// Pictures: made ready for models that can see, and read with OCR for those that can't.
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { createCanvas, loadImage } from "@napi-rs/canvas";
import { Unreadable, result } from "./util.js";
import { toPng, toolsDir } from "./media.js";

const require = createRequire(import.meta.url);
const VIEW = 1568; // longest side sent to a model; more is scaled down by the models anyway
const SCAN = 3000;

// ------------------------------------------------------------------ OCR
const ocr = new Map(); // languages -> tesseract worker
async function reader(codes) {
  const key = codes.join("+");
  if (!ocr.has(key)) {
    const { createWorker, OEM } = await import("tesseract.js");
    // The language data ships with Stayember, so nothing is downloaded or sent anywhere.
    const langPath = path.join(toolsDir(), "ocr");
    fs.mkdirSync(langPath, { recursive: true });
    for (const code of codes) {
      const name = `${code}.traineddata.gz`;
      if (!fs.existsSync(path.join(langPath, name))) fs.copyFileSync(path.join(require(`@tesseract.js-data/${code}`).langPath, name), path.join(langPath, name));
    }
    const w = await createWorker(codes, OEM.LSTM_ONLY, { langPath, cacheMethod: "none", errorHandler: () => {} });
    await w.setParameters({ preserve_interword_spaces: "1" });
    ocr.set(key, w);
  }
  return ocr.get(key);
}
export async function closeOcr() {
  await Promise.all([...ocr.values()].map((w) => w.terminate().catch(() => {})));
  ocr.clear();
}

async function scan(codes, png) {
  const { data } = await (await reader(codes)).recognize(png, {}, { blocks: true, text: false });
  const lines = [];
  let sum = 0;
  let count = 0;
  for (const block of data.blocks || [])
    for (const para of block.paragraphs) {
      for (const line of para.lines) {
        // Photos without text produce random letters with low confidence: leave those out.
        const words = line.words.filter((w) => w.confidence >= 45 && w.text.trim());
        const good = words.filter((w) => w.confidence >= 70 && /[\p{L}\p{N}]{2,}/u.test(w.text));
        if (!good.length || good.length < line.words.length * 0.3) continue;
        lines.push(words.map((w) => w.text).join(" "));
        for (const w of words) (sum += w.confidence), count++;
      }
      lines.push("");
    }
  return { text: lines.join("\n").replace(/\n{3,}/g, "\n\n").trim(), confidence: count ? Math.round(sum / count) : 0 };
}

export async function readText(canvas) {
  const png = canvas.toBuffer("image/png");
  const first = await scan(["eng"], png);
  if (first.confidence >= 80 && first.text.length > 20) return first;
  // Not clear English: try with Hindi as well and keep whichever is more certain.
  const second = await scan(["eng", "hin"], png);
  return second.text && second.confidence > first.confidence ? second : first;
}

// ------------------------------------------------------------------ pictures
function fit(img, longest, grow = 1) {
  const scale = Math.min(grow, longest / Math.max(img.width, img.height));
  const canvas = createCanvas(Math.max(1, Math.round(img.width * scale)), Math.max(1, Math.round(img.height * scale)));
  const g = canvas.getContext("2d");
  g.fillStyle = "#fff"; // transparent pictures would turn black as JPEG
  g.fillRect(0, 0, canvas.width, canvas.height);
  g.drawImage(img, 0, 0, canvas.width, canvas.height);
  return canvas;
}
export const viewJpeg = (img) => fit(img, VIEW).toBuffer("image/jpeg", 85);

function fromPixels(width, height, data) {
  const canvas = createCanvas(width, height);
  const g = canvas.getContext("2d");
  const image = g.createImageData(width, height);
  image.data.set(data.subarray ? data.subarray(0, image.data.length) : new Uint8ClampedArray(data));
  g.putImageData(image, 0, 0);
  return canvas;
}

// Decodes any picture format into one or more pages.
export async function decode(buf, ext = "") {
  const magic = buf.toString("latin1", 0, 12);
  if (/^(II\*\0|MM\0\*)/.test(magic)) {
    try {
      const UTIF = (await import("utif2")).default;
      const pages = UTIF.decode(buf).filter((p) => p.t256);
      return pages.map((p) => {
        UTIF.decodeImage(buf, p);
        return fromPixels(p.width, p.height, UTIF.toRGBA8(p));
      });
    } catch {}
  }
  if (/^....ftyp(hei|hev|mif|msf)/s.test(magic)) {
    const heic = (await import("heic-decode")).default;
    const { width, height, data } = await heic({ buffer: buf });
    return [fromPixels(width, height, data)];
  }
  try {
    const img = await loadImage(buf);
    if (img.width && img.height) return [img];
  } catch {}
  const png = await toPng(buf, ext);
  if (!png) throw new Unreadable("the picture is damaged or in a format Stayember can't open");
  return [await loadImage(png)];
}

export async function readImage(buf, { ext, progress, label = "picture" }) {
  progress?.("Reading the picture");
  const pages = await decode(buf, ext);
  const out = result("Picture", { detail: `${pages[0].width} × ${pages[0].height}${pages.length > 1 ? `, ${pages.length} pages` : ""}` });
  const texts = [];
  for (const [i, page] of pages.slice(0, 100).entries()) {
    if (pages.length > 1) progress?.(`Reading page ${i + 1} of ${pages.length}`);
    if (i < 20) out.images.push({ label: pages.length > 1 ? `${label}, page ${i + 1}` : label, buf: viewJpeg(page) });
    const { text, confidence } = await readText(fit(page, SCAN, 2));
    if (text) texts.push(`${pages.length > 1 ? `Page ${i + 1}: t` : "T"}ext in the picture (read by OCR, ${confidence}% certain, may contain mistakes):\n${text}`);
  }
  if (pages.length > 100) (out.status = "partial"), out.notes.push(`Only the first 100 of ${pages.length} pages were read.`);
  if (pages.length > 20) out.notes.push("Models see the first 20 pages as pictures; the text of later pages comes from OCR.");
  out.text = texts.join("\n\n") || "No readable text was found in the picture.";
  return out;
}

