import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { COMMAND_FLAGS, EXIT, run, unknownFlag } from "./cli.ts";
import { harness } from "./test-kit.ts";

// The dispatch switch in run(), split into one block per top-level command word.
function dispatchBlocks(): Map<string, string> {
  const src = readFileSync(new URL("./cli.ts", import.meta.url), "utf8");
  const start = src.indexOf("switch (cmd) {");
  const end = src.indexOf("throw new Usage(cmd ?", start);
  assert.ok(start > 0 && end > start, "cannot locate run()'s dispatch switch");
  const body = src.slice(start, end);
  const blocks = new Map<string, string>();
  const heads = [...body.matchAll(/^ {6}case "([^"]+)":/gm)];
  for (const [i, m] of heads.entries()) blocks.set(m[1]!, body.slice(m.index, heads[i + 1]?.index ?? body.length));
  return blocks;
}

const table = Object.keys(COMMAND_FLAGS);

test("every dispatched command and subcommand has a COMMAND_FLAGS entry, and every entry is dispatched", () => {
  const blocks = dispatchBlocks();
  assert.ok(blocks.size > 30, `parsed only ${blocks.size} commands`);
  const expected: string[] = [];
  for (const [cmd, block] of blocks) {
    const subs = [...new Set([...block.matchAll(/sub === "([^"]+)"/g)].map((m) => m[1]!))];
    if (subs.length === 0) expected.push(cmd);
    else expected.push(...subs.map((s) => `${cmd} ${s}`));
  }
  assert.deepEqual(
    expected.filter((k) => !(k in COMMAND_FLAGS)),
    [],
    "add these to COMMAND_FLAGS",
  );
  assert.deepEqual(
    table.filter((k) => !expected.includes(k)),
    [],
    "these COMMAND_FLAGS entries are not dispatched by run()",
  );
});

test("every flag a handler reads is listed for its command", () => {
  for (const [cmd, block] of dispatchBlocks()) {
    const read = new Set<string>();
    for (const m of block.matchAll(/\b(?:flag|has)\("([^"]+)"\)/g)) read.add(m[1]!);
    if (/\bidemKey\(/.test(block)) read.add("key");
    for (const m of block.matchAll(/for \(const k of \[([^\]]*)\]\)/g)) for (const q of m[1]!.matchAll(/"([^"]+)"/g)) read.add(q[1]!);
    const listed = new Set(table.filter((k) => k === cmd || k.startsWith(`${cmd} `)).flatMap((k) => COMMAND_FLAGS[k]!));
    assert.deepEqual(
      [...read].filter((f) => !listed.has(f) && f !== "json" && f !== "no-color"),
      [],
      `${cmd} reads flags missing from COMMAND_FLAGS`,
    );
  }
});

test("every command rejects an unknown flag with a usage error naming the flag and command, and runs nothing", async () => {
  for (const key of table) {
    const h = harness(() => {
      throw new Error("daemon must not be called");
    });
    const code = await run([...key.split(" "), "--definitely-unknown"], h.io);
    assert.equal(code, EXIT.usage, key);
    assert.equal(h.calls.length, 0, `${key} made a call`);
    assert.match(h.err.join("\n"), new RegExp(`unknown flag --definitely-unknown for \`${key}\``), key);
  }
});

test("unknown flags are caught wherever they sit, with values and global flags handled", async () => {
  const h = harness(() => ({ status: 201, body: {} }));
  assert.equal(await run(["spawn", "--task", "t", "--budjet", "$5"], h.io), EXIT.usage);
  assert.match(h.err.join("\n"), /unknown flag --budjet for `spawn`; it accepts --task .*--budget/);
  assert.equal(h.calls.length, 0);
  // -f is logs' short alias, so it is unknown elsewhere and named as typed
  const f = harness(() => ({ status: 200, body: {} }));
  assert.equal(await run(["kill", "a1", "-f"], f.io), EXIT.usage);
  assert.match(f.err.join("\n"), /unknown flag -f for `kill`/);
  // under --json the usage error is a JSON document on stdout
  const j = harness(() => ({ status: 200, body: {} }));
  assert.equal(await run(["kill", "a1", "--nope", "--json"], j.io), EXIT.usage);
  assert.match(JSON.parse(j.out.join("\n")).error, /unknown flag --nope for `kill`/);
});

test("declared flags, global flags and text after -- are not rejected", () => {
  for (const key of table) {
    const [cmd, sub] = key.split(" ");
    for (const f of [...COMMAND_FLAGS[key]!, "json", "no-color"]) assert.equal(unknownFlag(cmd, sub, [`--${f}`]), null, `${key} --${f}`);
  }
  assert.equal(unknownFlag("logs", undefined, ["-f"]), null);
  assert.equal(unknownFlag("nope", undefined, ["--x"]), null, "unknown commands keep their own error");
});

test("a flag after -- is positional, not an unknown flag", async () => {
  const h = harness(() => ({ status: 201, body: {} }));
  await run(["send", "a1", "--", "--definitely-unknown"], h.io);
  assert.doesNotMatch(h.err.join("\n"), /unknown flag/);
  assert.equal(h.calls.length, 1);
});
