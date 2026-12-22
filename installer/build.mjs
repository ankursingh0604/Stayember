// Makes the three files the install command downloads: install.ps1, latest.json and the app itself.
//
//   npm run package                          uses the GitHub repo in config.json
//   npm run package -- --source <address>    any other web address (also used for testing)
//   npm run package -- --out <folder>        default: dist
//
// Upload everything in the output folder to a GitHub Release marked "latest".
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, "..");
const option = (name) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : undefined;
};

const config = JSON.parse(fs.readFileSync(path.join(HERE, "config.json"), "utf8"));
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
const source = (option("source") || `https://github.com/${config.repo}/releases/latest/download`).replace(/\/+$/, "");
if (source.includes("OWNER/REPO")) {
  console.error("Set the GitHub repo in installer/config.json first, or pass --source.");
  process.exit(1);
}
const out = path.resolve(option("out") || path.join(ROOT, "dist"));

// Only these go in. Anything else in the folder (backups, screenshots, tests, data) stays out.
const INCLUDE = [
  "bin", "src", "public", "package.json", "package-lock.json",
  "installer/icon.ico", "installer/update.ps1", "installer/uninstall.ps1",
];
const OPTIONAL = ["LICENSE", "LICENSE.txt", "LICENSE.md", "NOTICE", "NOTICE.md", "NOTICE.txt", "THIRD-PARTY-NOTICES.md", "THIRD-PARTY-NOTICES.txt", "THIRD_PARTY_NOTICES.md"];

const fill = (text) =>
  text
    .replaceAll("__NAME__", config.name)
    .replaceAll("__COMMAND__", config.command)
    .replaceAll("__SOURCE__", source)
    .replaceAll("__BIN__", path.basename(pkg.bin[config.command] || Object.values(pkg.bin)[0]));

const stage = fs.mkdtempSync(path.join(os.tmpdir(), "stayember-package-"));
try {
  for (const item of [...INCLUDE, ...OPTIONAL.filter((f) => fs.existsSync(path.join(ROOT, f)))]) {
    fs.cpSync(path.join(ROOT, item), path.join(stage, item), { recursive: true });
  }
  for (const f of ["update.ps1", "uninstall.ps1"]) {
    const file = path.join(stage, "installer", f);
    fs.writeFileSync(file, fill(fs.readFileSync(file, "utf8")));
  }
  fs.mkdirSync(out, { recursive: true });
  const file = `${config.command}-${pkg.version}.tar.gz`;
  // Relative names only: some versions of tar read "C:" in a path as a computer name.
  execFileSync("tar", ["-czf", file, ...fs.readdirSync(stage)], { cwd: stage });
  fs.copyFileSync(path.join(stage, file), path.join(out, file));
  const sha256 = crypto.createHash("sha256").update(fs.readFileSync(path.join(out, file))).digest("hex");
  fs.writeFileSync(path.join(out, "latest.json"), `${JSON.stringify({ version: pkg.version, file, sha256, node: config.node }, null, 2)}\n`);
  fs.writeFileSync(path.join(out, "install.ps1"), fill(fs.readFileSync(path.join(HERE, "install.ps1"), "utf8")));
  console.log(`Made ${file}, latest.json and install.ps1 in ${out}`);
  console.log(`Install command: irm ${source}/install.ps1 | iex`);
} finally {
  fs.rmSync(stage, { recursive: true, force: true });
}
