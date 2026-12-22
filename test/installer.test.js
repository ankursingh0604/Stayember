// The package the install command downloads, and fetching ffmpeg only when it's needed.
import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");

test("npm run package: makes a complete package with nothing personal in it", (t) => {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), "stayember-dist-"));
  t.after(() => fs.rmSync(out, { recursive: true, force: true }));
  execFileSync(process.execPath, [path.join(ROOT, "installer", "build.mjs"), "--out", out, "--source", "https://example.test/dl/"]);
  const latest = JSON.parse(fs.readFileSync(path.join(out, "latest.json"), "utf8"));
  const file = path.join(out, latest.file);
  assert.equal(crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex"), latest.sha256);
  assert.match(latest.node.sha256, /^[0-9a-f]{64}$/);

  const names = execFileSync("tar", ["-tzf", latest.file], { cwd: out, encoding: "utf8" }).split(/\r?\n/).filter(Boolean);
  for (const need of ["src/server.js", "bin/stayember.js", "public/index.html", "package-lock.json", "installer/uninstall.ps1", "installer/update.sh", "installer/uninstall.sh", "installer/icon.ico"]) assert.ok(names.includes(need), need);
  assert.deepEqual(names.filter((n) => /node_modules|backup|screenshots|^test|data\.json|\.env|\.log$/.test(n)), []);

  const script = fs.readFileSync(path.join(out, "install.ps1"), "utf8");
  assert.doesNotMatch(script, /__(NAME|COMMAND|SOURCE|BIN)__/);
  assert.match(script, /https:\/\/example\.test\/dl'/);
  const sh = fs.readFileSync(path.join(out, "install.sh"), "utf8");
  assert.doesNotMatch(sh, /__[A-Z_0-9]+__|\r/);
  assert.ok(sh.includes(latest.sha256) && sh.includes(latest.file));
  assert.equal(new Set(sh.match(/node_sha=[0-9a-f]{64}/g)).size, 4);
  // Windows PowerShell 5.1 misreads anything else in a file without a byte order mark
  for (const f of ["install.ps1", "update.ps1", "uninstall.ps1"]) assert.match(fs.readFileSync(path.join(ROOT, "installer", f), "latin1"), /^[\x00-\x7f]*$/, f);
});
