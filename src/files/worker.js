// Reads one file in its own process, so a huge or damaged file can't slow down or crash
// Stayember. Usage: node worker.js <folder> (holding "original" and meta.json).
import fs from "node:fs";
import path from "node:path";
import { extract, context, describe, closeOcr, Unreadable } from "./extract.js";

const dir = process.argv[2];
const meta = JSON.parse(fs.readFileSync(path.join(dir, "meta.json"), "utf8"));
const MAX_IMAGES = 20;
let last = 0;
const progress = (text) => {
  const now = Date.now();
  if (now - last < 250) return;
  last = now;
  process.send?.({ progress: text });
};

let out;
try {
  const r = await extract(path.join(dir, "original"), meta.name, context(progress));
  // Keep pictures spread over the whole file when there are too many.
  const all = r.images.filter((i) => i.buf);
  const keep = all.length <= MAX_IMAGES ? all : Array.from({ length: MAX_IMAGES }, (_, i) => all[Math.floor((i * all.length) / MAX_IMAGES)]);
  if (keep.length < all.length) r.notes.push(`${keep.length} of its ${all.length} pictures are shown to the model.`);
  const images = keep.map((img, i) => {
    fs.writeFileSync(path.join(dir, `image-${i}.jpg`), img.buf);
    return { file: `image-${i}.jpg`, label: img.label };
  });
  fs.writeFileSync(path.join(dir, "text.txt"), r.text);
  out = { status: r.status, kind: r.kind, detail: describe(r), notes: r.notes, chars: r.text.length, images };
} catch (e) {
  const reason = e instanceof Unreadable ? e.message : `it seems damaged or isn't what its name says (${e.message})`;
  if (!(e instanceof Unreadable)) console.error(e);
  fs.writeFileSync(path.join(dir, "text.txt"), "");
  out = { status: "unreadable", kind: "File", detail: "", notes: [`Stayember couldn't read this file: ${reason}.`], chars: 0, images: [] };
}
await closeOcr();
await new Promise((resolve) => (process.send ? process.send({ done: out }, resolve) : (console.log(JSON.stringify(out, null, 1)), resolve())));
process.exit(0);
