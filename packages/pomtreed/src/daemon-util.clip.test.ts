import assert from "node:assert/strict";
import { test } from "node:test";
import { clipAgentText, clipAgentTextBytes } from "./daemon-util.ts";

test("clipAgentText removes each invisible class", () => {
  const cases: [string, string][] = [
    ["bidi override", "a\u202eb"],
    ["bidi isolates", "a\u2066b\u2069c"],
    ["zero-width", "a\u200bb\u200dc"],
    ["BOM", "a\ufeffb"],
    ["line separator", "a\u2028b"],
  ];
  for (const [name, input] of cases) assert.equal(clipAgentText(input, 100), input.replace(/[^a-c]/g, ""), name);
});

test("clipAgentText still strips control characters and caps with the marker, counting visible text only", () => {
  assert.equal(clipAgentText("a\u0000b\u001b[1mc", 100), "ab[1mc");
  assert.equal(clipAgentText(`${"\u200b".repeat(50)}abcdef`, 4), "abcd… [truncated 2 chars]");
});

test("clipAgentText leaves ordinary visible text unchanged", () => {
  for (const s of ["line one\n\tindented", "café naïve Ångström", "日本語のテキスト", "ok 👍 done"]) assert.equal(clipAgentText(s, 100), s);
});

test("clipAgentTextBytes keeps the result within the byte cap for ASCII and 2/3/4-byte characters, marker included", () => {
  for (const ch of ["a", "é", "日", "👍"]) {
    for (const cap of [60, 61, 62, 63, 64, 100]) {
      const out = clipAgentTextBytes(ch.repeat(500), cap);
      assert.ok(Buffer.byteLength(out) <= cap, `${ch} cap ${cap}: ${Buffer.byteLength(out)}`);
      assert.match(out, /… \[truncated \d+ chars\]$/);
      assert.ok(!out.includes("\ufffd"), "no split code point");
    }
  }
});

test("clipAgentTextBytes reports the removed code points and leaves text within the cap unchanged", () => {
  const out = clipAgentTextBytes("a".repeat(100), 50);
  const [, kept, removed] = /^(a*)… \[truncated (\d+) chars\]$/.exec(out)!;
  assert.equal(kept!.length + Number(removed), 100);
  assert.ok(Buffer.byteLength(out) <= 50 && Buffer.byteLength(out) >= 48, `${Buffer.byteLength(out)}`);
  assert.equal(clipAgentTextBytes("日本語", 9), "日本語");
  assert.equal(clipAgentTextBytes("a\u202eb\u0000c", 3), "abc");
});

test("clipAgentTextBytes with a cap smaller than the marker returns an unmarked prefix within the cap", () => {
  assert.equal(clipAgentTextBytes("abcdefghij", 5), "abcde");
  assert.equal(clipAgentTextBytes("日本語日本語日本語", 5), "日");
  assert.equal(clipAgentTextBytes("👍👍", 3), "");
  assert.equal(clipAgentTextBytes("abc", 0), "");
});
