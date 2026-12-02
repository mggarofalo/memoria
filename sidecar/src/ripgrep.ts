import { spawn } from "node:child_process";

/**
 * The `rg` binary, run as a child process: regex work stays off the event loop, and a run
 * can be killed. Nothing here knows about documents or the index; `grep.ts` does.
 */

/** Longest line `rg` prints in full. Longer ones print as a preview of this many bytes. */
export const MAX_COLUMNS = 400;

export interface RgSearch {
  pattern: string;
  fixed: boolean;
  ignoreCase: boolean;
  word: boolean;
  /** Lines of context on each side. */
  context: number;
  maxPerDocument: number;
  maxFileBytes: number;
}

/**
 * Plain output, never `--json`, which ignores `--max-columns` and so has no bound per line.
 * `--engine default` because `auto` turns to PCRE2, which backtracks, for a pattern with a
 * backreference; the default engine refuses one instead. `--no-config` so no file changes
 * any of this. The pattern follows `-e`, so it can never be read as a flag, and `--` ends
 * the flags before the paths.
 */
export function rgArgs(search: RgSearch, paths: readonly string[]): string[] {
  return [
    "--no-config",
    "--no-messages",
    "--engine", "default",
    "-j1",
    "--no-follow",
    "--color", "never",
    "--line-number",
    "--with-filename",
    "--null",
    "--no-heading",
    "--max-columns", String(MAX_COLUMNS),
    "--max-columns-preview",
    "--max-count", String(search.maxPerDocument),
    "--max-filesize", String(search.maxFileBytes),
    "--regex-size-limit", "1M",
    "--dfa-size-limit", "16M",
    ...(search.fixed ? ["--fixed-strings"] : []),
    ...(search.ignoreCase ? ["--ignore-case"] : []),
    ...(search.word ? ["--word-regexp"] : []),
    ...(search.context > 0 ? ["--context", String(search.context)] : []),
    "-e", search.pattern,
    "--",
    ...paths,
  ];
}

export interface RgOutcome {
  /** Null when the process ended on a signal, or never started. */
  exitCode: number | null;
  /** The start of what it wrote to stderr. */
  stderr: string;
  /** This side stopped it: the reader asked to, or the signal fired. */
  stopped: boolean;
}

export interface Ripgrep {
  /** Runs `rg` with these arguments, handing each chunk of stdout to `onData`, which returns false to stop the run. */
  run(args: readonly string[], onData: (chunk: Buffer) => boolean, signal: AbortSignal): Promise<RgOutcome>;
}

const MAX_STDERR = 4096;

export function spawnRipgrep(binary = "rg"): Ripgrep {
  return {
    run: (args, onData, signal) =>
      new Promise((resolve) => {
        let stderr = "";
        let stopped = false;
        let settled = false;
        const child = spawn(binary, args, { stdio: ["ignore", "pipe", "pipe"], shell: false, windowsHide: true });
        const stop = (): void => {
          if (stopped) return;
          stopped = true;
          child.kill("SIGKILL");
        };
        const settle = (exitCode: number | null): void => {
          if (settled) return;
          settled = true;
          signal.removeEventListener("abort", stop);
          resolve({ exitCode, stderr, stopped });
        };
        if (signal.aborted) stop();
        else signal.addEventListener("abort", stop, { once: true });
        child.stdout.on("data", (chunk: Buffer) => {
          if (!stopped && !onData(chunk)) stop();
        });
        child.stderr.on("data", (chunk: Buffer) => {
          if (stderr.length < MAX_STDERR) stderr = (stderr + chunk.toString("utf8")).slice(0, MAX_STDERR);
        });
        child.on("error", (err) => {
          stderr ||= err.message;
          settle(null);
        });
        child.on("close", (code) => settle(code));
      }),
  };
}

export interface RipgrepStatus {
  /** `rg --version`'s first line, or null when grep cannot run. */
  version: string | null;
  /** Why not, when it cannot. */
  reason: string | null;
}

/**
 * Can grep run here? Asks for the version, then runs the full set of flags a grep uses over
 * empty input, which an `rg` that lacks one of them refuses. No match is exit code 1.
 */
export async function probeRipgrep(rg: Ripgrep): Promise<RipgrepStatus> {
  const never = new AbortController().signal;
  let out = "";
  const version = await rg.run(["--version"], (chunk) => ((out += chunk.toString("utf8")), true), never);
  if (version.exitCode !== 0) return { version: null, reason: `rg --version failed: ${firstLine(version.stderr) || `exit code ${version.exitCode}`}` };
  const flags = rgArgs({ pattern: "memoria", fixed: false, ignoreCase: true, word: true, context: 1, maxPerDocument: 1, maxFileBytes: 1024 }, ["-"]);
  const check = await rg.run(flags, () => true, never);
  if (check.exitCode !== 1) return { version: null, reason: `rg does not accept the flags grep uses: ${firstLine(check.stderr) || `exit code ${check.exitCode}`}` };
  return { version: firstLine(out), reason: null };
}

function firstLine(text: string): string {
  return text.split("\n")[0]!.trim();
}

/** What `rg` says about a pattern it cannot use, as a caller's error. Null for anything else. */
export function patternProblem(stderr: string): { code: "invalid_pattern" | "pattern_too_complex"; message: string } | null {
  if (/exceeds size limit/i.test(stderr)) {
    return { code: "pattern_too_complex", message: "The pattern compiles to more than the size limit allows. Use a simpler one." };
  }
  if (!/regex parse error/i.test(stderr)) return null;
  // Only rg's reason, as the rest repeats the pattern and suggests PCRE2, which grep never uses.
  const reason = /^error: (.*)$/m.exec(stderr)?.[1]?.trim();
  return { code: "invalid_pattern", message: `Invalid pattern${reason ? `: ${reason.slice(0, 300)}` : ""}` };
}
