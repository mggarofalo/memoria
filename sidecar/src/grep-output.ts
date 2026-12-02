/**
 * Reads `rg --null --line-number --with-filename --no-heading` output as it arrives and keeps
 * what fits. Each line is `<path>\0<line>:<text>` for a match or `<path>\0<line>-<text>` for
 * context; anything else (the `--` between groups, a note about a binary file) is skipped.
 * It holds no more than one partial line, and tells the caller to stop at either limit.
 */

export interface RawMatch {
  /** The path as `rg` was given it. */
  path: string;
  line: number;
  text: string;
  before: string[];
  after: string[];
}

export type StopReason = "max_matches" | "bytes";

export interface CollectorLimits {
  maxMatches: number;
  /** Budget for paths, text and context across every match. */
  maxBytes: number;
  /** Lines of context `rg` was asked for on each side. */
  context: number;
}

/** What a match costs in the response beyond its text: field names, numbers, docid, quotes. */
const MATCH_OVERHEAD = 160;
/** A line longer than this cannot come from `--max-columns`, so the output is not what it should be. */
const MAX_PENDING = 64 * 1024;

const LINE = /^(\d{1,9})([:-])/;

interface ContextLine {
  line: number;
  text: string;
}

export class OutputCollector {
  readonly matches: RawMatch[] = [];
  stopReason: StopReason | null = null;
  readonly #limits: CollectorLimits;
  #pending: Buffer[] = [];
  #pendingBytes = 0;
  #bytes = 0;
  #file: string | null = null;
  #last: RawMatch | null = null;
  #context: ContextLine[] = [];

  constructor(limits: CollectorLimits) {
    this.#limits = limits;
  }

  /** Takes the next chunk. False once a limit is reached: stop the run, and push no more. */
  push(chunk: Buffer): boolean {
    let start = 0;
    let newline = chunk.indexOf(0x0a, start);
    while (newline >= 0 && this.stopReason === null) {
      this.#line(this.#take(chunk.subarray(start, newline)));
      start = newline + 1;
      newline = chunk.indexOf(0x0a, start);
    }
    if (this.stopReason !== null) return false;
    const rest = chunk.subarray(start);
    if (rest.length > 0) {
      this.#pending.push(rest);
      this.#pendingBytes += rest.length;
    }
    if (this.#pendingBytes > MAX_PENDING) this.stopReason = "bytes";
    return this.stopReason === null;
  }

  /** The run ended: a last line with no newline still counts. */
  finish(): void {
    if (this.stopReason === null && this.#pendingBytes > 0) this.#line(this.#take(Buffer.alloc(0)));
  }

  /** Starts a new batch of files, so context never joins lines from two runs. */
  reset(): void {
    this.#pending = [];
    this.#pendingBytes = 0;
    this.#file = null;
    this.#last = null;
    this.#context = [];
  }

  #take(tail: Buffer): Buffer {
    if (this.#pending.length === 0) return tail;
    const whole = Buffer.concat([...this.#pending, tail]);
    this.#pending = [];
    this.#pendingBytes = 0;
    return whole;
  }

  #line(raw: Buffer): void {
    const nul = raw.indexOf(0);
    if (nul < 0) return;
    const rest = raw.subarray(nul + 1).toString("utf8");
    const head = LINE.exec(rest);
    if (!head) return;
    const path = raw.subarray(0, nul).toString("utf8");
    if (path !== this.#file) {
      this.#file = path;
      this.#last = null;
      this.#context = [];
    }
    const line = Number(head[1]);
    const text = rest.slice(head[0].length).replace(/\r$/, "");
    if (head[2] === ":") this.#match(path, line, text);
    else this.#contextLine(line, text);
  }

  #match(path: string, line: number, text: string): void {
    if (this.matches.length >= this.#limits.maxMatches) {
      this.stopReason = "max_matches";
      return;
    }
    const before = this.#context.filter((c) => c.line >= line - this.#limits.context).map((c) => c.text);
    if (!this.#spend(MATCH_OVERHEAD + byteLength(path) + byteLength(text) + before.reduce((n, t) => n + byteLength(t) + 4, 0))) return;
    const match: RawMatch = { path, line, text, before, after: [] };
    this.matches.push(match);
    this.#last = match;
    this.#context = [];
  }

  #contextLine(line: number, text: string): void {
    const last = this.#last;
    if (last && last.after.length < this.#limits.context && line === last.line + last.after.length + 1) {
      if (!this.#spend(byteLength(text) + 4)) return;
      last.after.push(text);
    }
    this.#context.push({ line, text });
    if (this.#context.length > this.#limits.context) this.#context.shift();
  }

  #spend(bytes: number): boolean {
    if (this.#bytes + bytes > this.#limits.maxBytes) {
      this.stopReason = "bytes";
      return false;
    }
    this.#bytes += bytes;
    return true;
  }
}

function byteLength(text: string): number {
  return Buffer.byteLength(text, "utf8");
}
