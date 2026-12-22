// Archives (zip, 7z, rar, tar, gz, bz2, xz, iso, cab…) through 7-Zip compiled to
// WebAssembly. Files are unpacked in memory only, so nothing inside an archive can
// write to, or link to, the real disk.
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { Unreadable } from "./util.js";

const require = createRequire(import.meta.url);

async function run(file, args) {
  const SevenZip = require("7z-wasm");
  const lines = [];
  const z = await SevenZip({ print: (l) => lines.push(l.replace(/^.*\x08/, "")), // drops the progress counter
    printErr: (l) => lines.push(l), stdin: () => null });
  z.FS.mkdir("/in");
  z.FS.mount(z.NODEFS, { root: path.dirname(path.resolve(file)) }, "/in");
  z.FS.mkdir("/out");
  z.FS.chdir("/out");
  let code = 0;
  try {
    code = z.callMain([...args, "-p", "-y", "--", `/in/${path.basename(file)}`]) || 0;
  } catch (e) {
    code = e.status ?? 2;
  }
  const said = lines.join("\n");
  if (/Wrong password|encrypted archive/i.test(said)) throw new Unreadable("the archive is password protected. Unpack it and attach the files inside");
  return { FS: z.FS, code, said };
}

export async function listArchive(file) {
  const { code, said } = await run(file, ["l", "-slt", "-ba"]);
  const entries = [];
  for (const block of said.split(/\n\s*\n/)) {
    const field = (k) => new RegExp(`^${k} = (.*)$`, "m").exec(block)?.[1];
    const name = field("Path");
    if (!name || field("Folder") === "+" || /^D/.test(field("Attributes") || "")) continue;
    entries.push({ name: name.replace(/\\/g, "/"), size: Number(field("Size")) || 0, encrypted: field("Encrypted") === "+", link: !!field("Symbolic Link") });
  }
  if (!entries.length && code) throw new Unreadable("the file is damaged or incomplete");
  return entries;
}

// Unpacks the wanted entries and calls each(name, buffer) for every regular file.
export async function unpack(file, skip, each) {
  const { FS, code } = await run(file, ["x", ...skip.map((s) => `-xr!${s}`)]);
  const walk = async (dir) => {
    for (const n of FS.readdir(dir)) {
      if (n === "." || n === "..") continue;
      const p = `${dir}/${n}`;
      const mode = FS.lstat(p).mode;
      if (FS.isDir(mode)) await walk(p);
      else if (FS.isFile(mode)) {
        const buf = Buffer.from(FS.readFile(p));
        FS.unlink(p);
        await each(p.slice(5), buf);
      }
    }
  };
  await walk("/out");
  return code;
}

// Takes named files out of a trusted .tar.bz2 (the speech model).
export async function unpackTo(file, dir, wanted) {
  // Windows 10+, macOS and Linux all have tar, which needs far less memory.
  const inside = `sherpa-onnx-${path.basename(dir)}`;
  const tar = spawnSync("tar", ["-xjf", path.basename(file), "-C", path.basename(dir), "--strip-components=1", ...wanted.map((w) => `${inside}/${w}`)], { cwd: path.dirname(file), windowsHide: true, stdio: "ignore" });
  if (tar.status === 0 && wanted.every((w) => fs.existsSync(path.join(dir, w)))) return;
  for (const w of wanted) fs.rmSync(path.join(dir, w), { force: true });
  const tmp = path.join(dir, "model.tar");
  await unpack(file, [], async (_n, buf) => fs.writeFileSync(tmp, buf));
  const found = new Map();
  await unpack(tmp, ["*.wav", ...["encoder.onnx", "decoder.onnx"].map((x) => `*-${x}`)], async (n, buf) => {
    const base = path.basename(n);
    if (wanted.includes(base)) found.set(base, buf);
  });
  fs.rmSync(tmp, { force: true });
  for (const w of wanted) {
    if (!found.has(w)) throw new Error(`${w} is missing from the download`);
    fs.writeFileSync(path.join(dir, `${w}.part`), found.get(w));
    fs.renameSync(path.join(dir, `${w}.part`), path.join(dir, w));
  }
}
