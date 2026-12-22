// Early versions were called Relay and Everlit. Existing data must keep working.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { defaultDataDir } from "../src/store.js";

// Runs fn as if on a Windows computer with this local app data folder.
function onWindows(local, fn) {
  const platform = Object.getOwnPropertyDescriptor(process, "platform");
  const saved = { ...process.env };
  Object.defineProperty(process, "platform", { ...platform, value: "win32" });
  for (const k of ["STAYEMBER_DATA_DIR"]) delete process.env[k];
  process.env.LOCALAPPDATA = local;
  try {
    return fn();
  } finally {
    Object.defineProperty(process, "platform", platform);
    process.env = saved;
  }
}

test("data from the app's old names is kept; new computers get a Stayember folder", () => {
  const local = fs.mkdtempSync(path.join(os.tmpdir(), "stayember-rename-"));
  const put = (name, file = "data.json") => {
    fs.mkdirSync(path.join(local, name), { recursive: true });
    fs.writeFileSync(path.join(local, name, file), "{}");
  };
  onWindows(local, () => {
    assert.equal(defaultDataDir(), path.join(local, "Stayember"));
    fs.mkdirSync(path.join(local, "RelayChat"));
    assert.equal(defaultDataDir(), path.join(local, "Stayember"), "an empty old folder doesn't count");
    put("RelayChat", "data.json.bak");
    assert.equal(defaultDataDir(), path.join(local, "RelayChat"), "a backup alone is enough");
    put("Everlit");
    assert.equal(defaultDataDir(), path.join(local, "Everlit"), "the newer old name wins");
    put("Stayember");
    assert.equal(defaultDataDir(), path.join(local, "Stayember"));
    process.env.STAYEMBER_DATA_DIR = "/elsewhere";
    assert.equal(defaultDataDir(), "/elsewhere");
  });
  fs.rmSync(local, { recursive: true, force: true });
});
