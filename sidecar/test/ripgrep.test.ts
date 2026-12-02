import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { patternProblem, probeRipgrep, rgArgs, spawnRipgrep, type Ripgrep, type RgOutcome } from "../src/ripgrep.ts";
import { realRg, skipWithoutRg } from "./grep-helpers.ts";
import { tempDir } from "./helpers.ts";

const base = { pattern: "x", fixed: false, ignoreCase: false, word: false, context: 0, maxPerDocument: 10, maxFileBytes: 1024 };

test("the pattern follows -e and the paths follow --, so neither can be read as a flag", () => {
  const args = rgArgs({ ...base, pattern: "--pre=sh" }, ["-rf", "/c/a.md"]);
  assert.equal(args[args.indexOf("-e") + 1], "--pre=sh");
  assert.deepEqual(args.slice(args.indexOf("--")), ["--", "-rf", "/c/a.md"]);
  assert.ok(!args.includes("--json") && !args.includes("--pcre2") && !args.includes("--follow"));
  assert.deepEqual(args.slice(args.indexOf("--engine"), args.indexOf("--engine") + 2), ["--engine", "default"]);
});

test("options turn on their flags, and only then", () => {
  const plain = rgArgs(base, []);
  for (const flag of ["--fixed-strings", "--ignore-case", "--word-regexp", "--context"]) assert.ok(!plain.includes(flag), flag);
  const all = rgArgs({ ...base, fixed: true, ignoreCase: true, word: true, context: 2, maxPerDocument: 7, maxFileBytes: 99 }, []);
  for (const flag of ["--fixed-strings", "--ignore-case", "--word-regexp"]) assert.ok(all.includes(flag), flag);
  assert.equal(all[all.indexOf("--context") + 1], "2");
  assert.equal(all[all.indexOf("--max-count") + 1], "7");
  assert.equal(all[all.indexOf("--max-filesize") + 1], "99");
});

test("rg's complaints about a pattern become a caller's error, and nothing else does", () => {
  assert.deepEqual(patternProblem("rg: compiled regex exceeds size limit of 1048576\n"), { code: "pattern_too_complex", message: "The pattern compiles to more than the size limit allows. Use a simpler one." });
  assert.equal(patternProblem("Compiled regex exceeds size limit of 1048576 bytes.\n")?.code, "pattern_too_complex", "rg 13's wording");
  assert.deepEqual(patternProblem("rg: regex parse error:\n    (?:(a)\\1)\n          ^^\nerror: backreferences are not supported\n\nConsider enabling PCRE2"), { code: "invalid_pattern", message: "Invalid pattern: backreferences are not supported" });
  assert.deepEqual(patternProblem("regex parse error:\n  weird"), { code: "invalid_pattern", message: "Invalid pattern" });
  assert.equal(patternProblem("/corpus/a.md: No such file or directory (os error 2)"), null);
  assert.equal(patternProblem(""), null);
});

function scripted(...outcomes: Array<RgOutcome & { stdout?: string }>): Ripgrep & { calls: string[][] } {
  const calls: string[][] = [];
  return {
    calls,
    run: async (args, onData) => {
      calls.push([...args]);
      const next = outcomes.shift()!;
      if (next.stdout) onData(Buffer.from(next.stdout));
      return next;
    },
  };
}

test("the probe reports the version when rg takes every flag", async () => {
  const rg = scripted({ exitCode: 0, stderr: "", stopped: false, stdout: "ripgrep 13.0.0\n-SIMD -AVX\n" }, { exitCode: 1, stderr: "", stopped: false });
  assert.deepEqual(await probeRipgrep(rg), { version: "ripgrep 13.0.0", reason: null });
  assert.deepEqual(rg.calls[0], ["--version"]);
  assert.equal(rg.calls[1]!.at(-1), "-", "the flag check reads empty input, never the disk");
});

test("the probe turns grep off when rg is missing or refuses a flag", async () => {
  assert.deepEqual(await probeRipgrep(scripted({ exitCode: null, stderr: "spawn rg ENOENT", stopped: false })), { version: null, reason: "rg --version failed: spawn rg ENOENT" });
  assert.deepEqual(await probeRipgrep(scripted({ exitCode: 2, stderr: "", stopped: false })), { version: null, reason: "rg --version failed: exit code 2" });
  const old = scripted({ exitCode: 0, stderr: "", stopped: false, stdout: "ripgrep 11.0.0\n" }, { exitCode: 2, stderr: "error: Found argument '--engine' which wasn't expected\n", stopped: false });
  assert.deepEqual(await probeRipgrep(old), { version: null, reason: "rg does not accept the flags grep uses: error: Found argument '--engine' which wasn't expected" });
  const silent = scripted({ exitCode: 0, stderr: "", stopped: false, stdout: "ripgrep 11.0.0\n" }, { exitCode: 2, stderr: "", stopped: false });
  assert.match((await probeRipgrep(silent)).reason!, /exit code 2$/);
});

test("a binary that is not there is reported, not thrown", async () => {
  const outcome = await spawnRipgrep(path.join(tmpdir(), "no-such-rg-binary")).run(["--version"], () => true, new AbortController().signal);
  assert.equal(outcome.exitCode, null);
  assert.match(outcome.stderr, /ENOENT/);
});

test("the real rg takes every flag grep uses", { skip: skipWithoutRg }, async () => {
  const status = await probeRipgrep(realRg);
  assert.equal(status.reason, null);
  assert.match(status.version!, /^ripgrep \d+\./);
});

test("the real rg stops when the reader says so, or when the signal fires", { skip: skipWithoutRg }, async () => {
  const dir = await tempDir("memoria-rg-");
  {
    const file = path.join(dir, "big.md");
    writeFileSync(file, "needle\n".repeat(200_000));
    let chunks = 0;
    const stopped = await realRg.run(rgArgs({ ...base, pattern: "needle", maxPerDocument: 1_000_000 }, [file]), () => ++chunks < 2, new AbortController().signal);
    assert.equal(stopped.stopped, true);
    assert.equal(chunks, 2, "nothing reaches the reader after it says stop");

    const aborted = new AbortController();
    aborted.abort();
    const early = await realRg.run(rgArgs({ ...base, pattern: "needle" }, [file]), () => true, aborted.signal);
    assert.equal(early.stopped, true);

    const late = new AbortController();
    const running = realRg.run(rgArgs({ ...base, pattern: "needle", maxPerDocument: 1_000_000 }, [file]), () => {
      late.abort();
      return true;
    }, late.signal);
    assert.equal((await running).stopped, true);

    const clean = await realRg.run(rgArgs({ ...base, pattern: "absent" }, [file]), () => true, new AbortController().signal);
    assert.deepEqual(clean, { exitCode: 1, stderr: "", stopped: false });
  }
});

test("the real rg's errors about patterns are the ones patternProblem knows", { skip: skipWithoutRg }, async () => {
  const dir = await tempDir("memoria-rg-");
  {
    const file = path.join(dir, "a.md");
    writeFileSync(file, "aa\n");
    const problem = async (pattern: string) => patternProblem((await realRg.run(rgArgs({ ...base, pattern }, [file]), () => true, new AbortController().signal)).stderr)?.code;
    assert.equal(await problem("a{1000}{1000}"), "pattern_too_complex");
    assert.equal(await problem("(a)\\1"), "invalid_pattern", "the default engine refuses a backreference rather than backtrack");
    assert.equal(await problem("(?=a)"), "invalid_pattern");
    assert.equal(await problem("(a"), "invalid_pattern");
    assert.equal(await problem("a+"), undefined);
  }
});
