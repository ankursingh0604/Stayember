import test from "node:test";
import assert from "node:assert/strict";
import { copiedKey } from "../public/keys.js";

test("a copied key is recognised for its own service only", () => {
  const old = `AIza${"a1B2-_c".repeat(5)}`;
  const now = `AQ.Ab8${"xY9_-z".repeat(8)}`;
  const groq = `gsk_${"aB3".repeat(16)}`;
  const zai = `${"0a".repeat(16)}.AbCdEf123456`;
  assert.equal(copiedKey("gemini", old), old);
  assert.equal(copiedKey("gemini", ` ${now}\n`), now);
  assert.equal(copiedKey("groq", groq), groq);
  assert.equal(copiedKey("zai", zai), zai);
  assert.equal(copiedKey("gemini", groq), null);
  assert.equal(copiedKey("groq", now), null);
});

test("anything else on the clipboard is left alone", () => {
  for (const t of ["", null, "hunter2-my-password", "AIza", "AQ.short", `my key is AIza${"a".repeat(35)}`, "https://aistudio.google.com/apikey"]) {
    assert.equal(copiedKey("gemini", t), null);
  }
  assert.equal(copiedKey("openrouter", "sk-or-v1-abc"), null);
});
