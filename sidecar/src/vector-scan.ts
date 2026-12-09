/**
 * The vector scan split across threads.
 *
 * One scan reads every vector in the index, about 920 MB, and a single thread reads it at a
 * fraction of what the memory bus allows: about 20–35 ms a search. With several searches at
 * once, they queue for the vector index's one thread. The vectors already live in a shared
 * WebAssembly memory (src/vector-table.ts), so helper threads (src/vector-scan-worker.ts) run
 * the same kernel over it, each on a range of rows, while the calling thread does the first
 * range. Each row's dot product is the same computation whichever thread does it, so the
 * answer is the same to the bit.
 *
 * Helpers that have not started yet are left out, and one that fails, or does not finish in
 * time, is stopped and its rows done by the caller, so a scan never waits on a thread that is gone.
 */
import { Worker } from "node:worker_threads";
import { instantiateKernel, type Dots } from "./vector-kernel.ts";

/** A helper's state, in its slot of the control block. */
export const STARTING = -1;
export const IDLE = 0;
export const WORK = 1;
export const DONE = 2;
export const FAILED = 3;
/** Per helper: state, then the kernel's five arguments. */
export const FIELDS = 6;

/** Below this many rows, splitting costs more than it saves. */
const MIN_SPLIT_ROWS = 8192;
/** A scan's range takes milliseconds; a helper this late is stuck. */
const STUCK_MS = 30_000;

const ENTRY = new URL(import.meta.url.endsWith(".ts") ? "./vector-scan-worker.ts" : "./vector-scan-worker.js", import.meta.url);

export interface VectorScanData {
  memory: WebAssembly.Memory;
  maxPages: number;
  control: SharedArrayBuffer;
  slot: number;
}

export interface SplitScan {
  readonly dots: Dots;
  /** Helpers ready for a range now. */
  idleHelpers(): number;
  close(): Promise<void>;
}

/** Rows `[start, start + count)` of `count` rows split into `parts` near-equal ranges. */
export function ranges(count: number, parts: number): Array<{ start: number; count: number }> {
  const per = Math.ceil(count / parts);
  const out: Array<{ start: number; count: number }> = [];
  for (let start = 0; start < count; start += per) out.push({ start, count: Math.min(per, count - start) });
  return out;
}

/** The kernel on `memory`, split across `helpers` threads besides the caller's. */
export function splitScan(memory: WebAssembly.Memory, maxPages: number, helpers: number): SplitScan {
  const own = instantiateKernel(memory, maxPages);
  const control = new SharedArrayBuffer(Math.max(1, helpers) * FIELDS * 4);
  const state = new Int32Array(control);
  const args = new Uint32Array(control);
  const live = Array.from({ length: helpers }, () => true);
  for (let h = 0; h < helpers; h++) state[h * FIELDS] = STARTING;
  const threads = Array.from({ length: helpers }, (_, slot) => {
    const worker = new Worker(ENTRY, { workerData: { memory, maxPages, control, slot } satisfies VectorScanData });
    worker.unref();
    worker.on("error", () => (live[slot] = false));
    worker.on("exit", () => (live[slot] = false));
    return worker;
  });

  const awaitHelper = (h: number): boolean => {
    const at = h * FIELDS;
    const deadline = Date.now() + STUCK_MS;
    while (Atomics.load(state, at) === WORK) {
      const left = deadline - Date.now();
      if (left <= 0 || Atomics.wait(state, at, WORK, left) === "timed-out") return false;
    }
    const done = Atomics.load(state, at) === DONE;
    Atomics.store(state, at, IDLE);
    return done;
  };

  const idle = (): number[] => live.flatMap((ok, h) => (ok && Atomics.load(state, h * FIELDS) === IDLE ? [h] : []));

  /** Hand each ready helper a range after the first; the caller's is the first. */
  const handOut = (ready: number[], query: number, rows: number, out: number, count: number, dim: number) => {
    const [first, ...rest] = ranges(count, ready.length + 1);
    const given = rest.map((range, k) => {
      const at = ready[k]! * FIELDS;
      args[at + 1] = query;
      args[at + 2] = rows + range.start * dim * 4;
      args[at + 3] = out + range.start * 4;
      args[at + 4] = range.count;
      args[at + 5] = dim;
      Atomics.store(state, at, WORK);
      Atomics.notify(state, at);
      return { h: ready[k]!, range };
    });
    return { first: first!, given };
  };

  /** The ranges whose helper failed or is stuck. Those helpers are stopped and not asked again. */
  const collect = (given: Array<{ h: number; range: { start: number; count: number } }>) =>
    given.filter(({ h }) => {
      if (awaitHelper(h)) return false;
      live[h] = false;
      void threads[h]!.terminate();
      return true;
    });

  const dots: Dots = (query, rows, out, count, dim) => {
    const ready = idle();
    if (ready.length === 0 || count < MIN_SPLIT_ROWS) return own(query, rows, out, count, dim);
    const { first, given } = handOut(ready, query, rows, out, count, dim);
    let failed: typeof given = [];
    try {
      own(query, rows, out, first.count, dim);
    } finally {
      // Every helper is collected, whatever happened here, so none is left mid-range.
      failed = collect(given);
    }
    for (const { range } of failed) own(query, rows + range.start * dim * 4, out + range.start * 4, range.count, dim);
  };

  return {
    dots,
    idleHelpers: () => idle().length,
    close: async () => {
      live.fill(false);
      await Promise.all(threads.map((t) => t.terminate()));
    },
  };
}
