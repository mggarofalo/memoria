import assert from "node:assert/strict";
import { test } from "node:test";
import { OutputCollector } from "../src/grep-output.ts";

const limits = { maxMatches: 100, maxBytes: 1_048_576, context: 0 };

function out(...lines: string[]): Buffer {
  return Buffer.from(lines.map((l) => `${l}\n`).join(""), "utf8");
}

const m = (path: string, line: number, text: string) => `${path}\0${line}:${text}`;
const c = (path: string, line: number, text: string) => `${path}\0${line}-${text}`;

test("reads matches, keeping colons, NULs aside, and the text exactly", () => {
  const collector = new OutputCollector(limits);
  assert.equal(collector.push(out(m("/c/a.md", 3, "foo.bar(: x"), m("/c/b:odd.md", 12, "  ECONNRESET: socket"))), true);
  collector.finish();
  assert.deepEqual(collector.matches, [
    { path: "/c/a.md", line: 3, text: "foo.bar(: x", before: [], after: [] },
    { path: "/c/b:odd.md", line: 12, text: "  ECONNRESET: socket", before: [], after: [] },
  ]);
  assert.equal(collector.stopReason, null);
});

test("a line split across chunks, and a last line with no newline, still count", () => {
  const collector = new OutputCollector(limits);
  const whole = Buffer.from(`${m("/c/a.md", 1, "héllo")}\n${m("/c/a.md", 2, "tail")}`, "utf8");
  // Split inside the two-byte é, so a chunk boundary in a character is handled too.
  const cut = whole.indexOf(0xc3) + 1;
  collector.push(whole.subarray(0, cut));
  collector.push(whole.subarray(cut));
  collector.finish();
  assert.deepEqual(collector.matches.map((x) => [x.line, x.text]), [[1, "héllo"], [2, "tail"]]);
});

test("a CRLF file's carriage return is not part of the text", () => {
  const collector = new OutputCollector(limits);
  collector.push(out(m("/c/a.md", 1, "windows\r")));
  assert.equal(collector.matches[0]!.text, "windows");
});

test("group separators, binary-file notes and anything unparsable are skipped", () => {
  const collector = new OutputCollector(limits);
  collector.push(out("--", "/c/bin.md: binary file matches (found \"\\0\" byte around offset 1)", "/c/a.md\0not a line number", m("/c/a.md", 5, "real")));
  assert.deepEqual(collector.matches.map((x) => x.line), [5]);
});

test("context lines become before and after, never crossing files or groups", () => {
  const collector = new OutputCollector({ ...limits, context: 2 });
  collector.push(out(
    c("/c/a.md", 1, "one"), c("/c/a.md", 2, "two"), m("/c/a.md", 3, "three"), c("/c/a.md", 4, "four"), m("/c/a.md", 5, "five"), c("/c/a.md", 6, "six"), c("/c/a.md", 7, "seven"),
    "--",
    c("/c/a.md", 20, "twenty"), m("/c/a.md", 21, "twenty-one"),
    c("/c/b.md", 1, "b-one"), m("/c/b.md", 2, "b-two"),
  ));
  assert.deepEqual(collector.matches.map(({ line, before, after }) => ({ line, before, after })), [
    { line: 3, before: ["one", "two"], after: ["four"] },
    { line: 5, before: ["four"], after: ["six", "seven"] },
    { line: 21, before: ["twenty"], after: [] },
    { line: 2, before: ["b-one"], after: [] },
  ]);
});

test("context left over from an earlier batch does not join the next one", () => {
  const collector = new OutputCollector({ ...limits, context: 1 });
  collector.push(Buffer.from(c("/c/a.md", 1, "dangling"), "utf8"));
  collector.reset();
  collector.push(out(m("/c/a.md", 2, "two")));
  assert.deepEqual(collector.matches.map((x) => [x.line, x.before]), [[2, []]]);
});

test("one match past maxMatches stops it, keeping the ones that fit", () => {
  const collector = new OutputCollector({ ...limits, maxMatches: 2 });
  assert.equal(collector.push(out(m("/c/a.md", 1, "a"), m("/c/a.md", 2, "b"))), true, "exactly at the limit is not yet truncated");
  assert.equal(collector.push(out(m("/c/a.md", 3, "c"), m("/c/a.md", 4, "d"))), false);
  assert.equal(collector.stopReason, "max_matches");
  assert.deepEqual(collector.matches.map((x) => x.line), [1, 2]);
  collector.finish();
  assert.equal(collector.matches.length, 2, "finish adds nothing once stopped");
});

test("the byte budget stops it, counting context as well as matches", () => {
  const collector = new OutputCollector({ maxMatches: 100, maxBytes: 600, context: 1 });
  const line = "x".repeat(150);
  assert.equal(collector.push(out(m("/c/a.md", 1, line), c("/c/a.md", 2, line))), true);
  assert.equal(collector.push(out(m("/c/a.md", 3, line))), false);
  assert.equal(collector.stopReason, "bytes");
  assert.deepEqual(collector.matches.map((x) => [x.line, x.after.length]), [[1, 1]]);
});

test("context that would pass the budget stops it too", () => {
  const collector = new OutputCollector({ maxMatches: 100, maxBytes: 200, context: 1 });
  collector.push(out(m("/c/a.md", 1, "short")));
  assert.equal(collector.push(out(c("/c/a.md", 2, "y".repeat(300)))), false);
  assert.equal(collector.stopReason, "bytes");
  assert.deepEqual(collector.matches[0]!.after, []);
});

test("a line with no end that outgrows any real line stops it", () => {
  const collector = new OutputCollector(limits);
  assert.equal(collector.push(Buffer.alloc(40 * 1024, 0x61)), true);
  assert.equal(collector.push(Buffer.alloc(40 * 1024, 0x61)), false);
  assert.equal(collector.stopReason, "bytes");
});
