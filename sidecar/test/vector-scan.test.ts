import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import { test } from "node:test";
import { instantiateKernel, WASM_PAGE_BYTES } from "../src/vector-kernel.ts";
import { ranges, splitScan } from "../src/vector-scan.ts";

const DIM = 16;
const MAX_PAGES = 256;

/** A shared memory laid out as the table lays it out: [query][dot products][rows]. */
function memoryWith(rows: number, outRows = rows): { memory: WebAssembly.Memory; outAt: number; rowsAt: number } {
  const outAt = DIM * 4;
  const rowsAt = Math.ceil((outAt + outRows * 4) / 16) * 16;
  const memory = new WebAssembly.Memory({ initial: Math.ceil((rowsAt + rows * DIM * 4) / WASM_PAGE_BYTES), maximum: MAX_PAGES, shared: true });
  const f32 = new Float32Array(memory.buffer);
  let s = 99;
  const next = () => ((s = (Math.imul(s, 1_664_525) + 1_013_904_223) >>> 0) / 2 ** 32) - 0.5;
  for (let i = 0; i < DIM; i++) f32[i] = next();
  for (let i = 0; i < rows * DIM; i++) f32[rowsAt / 4 + i] = next();
  return { memory, outAt, rowsAt };
}

async function helpersReady(scan: { idleHelpers(): number }, n: number): Promise<void> {
  for (let i = 0; i < 400 && scan.idleHelpers() < n; i++) await sleep(25);
  assert.equal(scan.idleHelpers(), n, "the helpers started");
}

test("ranges cover every row once, in order", () => {
  assert.deepEqual(ranges(10, 3), [{ start: 0, count: 4 }, { start: 4, count: 4 }, { start: 8, count: 2 }]);
  assert.deepEqual(ranges(4, 4), [0, 1, 2, 3].map((start) => ({ start, count: 1 })));
  assert.deepEqual(ranges(2, 4), [{ start: 0, count: 1 }, { start: 1, count: 1 }], "fewer ranges than parts when rows are few");
});

test("a split scan writes the same dot products, to the bit, as one thread does", async () => {
  const rows = 20_000;
  const { memory, outAt, rowsAt } = memoryWith(rows);
  const out = () => Float32Array.from(new Float32Array(memory.buffer, outAt, rows));
  instantiateKernel(memory, MAX_PAGES)(0, rowsAt, outAt, rows, DIM);
  const alone = out();
  const scan = splitScan(memory, MAX_PAGES, 3);
  try {
    await helpersReady(scan, 3);
    new Float32Array(memory.buffer, outAt, rows).fill(0);
    scan.dots(0, rowsAt, outAt, rows, DIM);
    assert.deepEqual(out(), alone);
    assert.equal(scan.idleHelpers(), 3, "each helper is free again");
    // A table too small to split is scanned by the caller alone, with the same answer.
    new Float32Array(memory.buffer, outAt, rows).fill(0);
    scan.dots(0, rowsAt, outAt, 100, DIM);
    assert.deepEqual(out().subarray(0, 100), alone.subarray(0, 100));
  } finally {
    await scan.close();
  }
  assert.equal(scan.idleHelpers(), 0);
  new Float32Array(memory.buffer, outAt, rows).fill(0);
  scan.dots(0, rowsAt, outAt, rows, DIM);
  assert.deepEqual(out(), alone, "closed, the caller scans alone");
});

test("a helper that fails leaves its rows to the caller, and is not asked again", async () => {
  const rows = 10_000;
  const { memory, outAt, rowsAt } = memoryWith(rows, rows * 2);
  instantiateKernel(memory, MAX_PAGES)(0, rowsAt, outAt, rows, DIM);
  const alone = Float32Array.from(new Float32Array(memory.buffer, outAt, rows));
  const scan = splitScan(memory, MAX_PAGES, 1);
  try {
    await helpersReady(scan, 1);
    // Twice the rows there are: the caller's half is in memory, the helper's runs past its end and traps.
    assert.throws(() => scan.dots(0, rowsAt, outAt, rows * 2, DIM), /out of bounds/);
    assert.equal(scan.idleHelpers(), 0, "a failed helper is set aside");
    new Float32Array(memory.buffer, outAt, rows).fill(0);
    scan.dots(0, rowsAt, outAt, rows, DIM);
    assert.deepEqual(Float32Array.from(new Float32Array(memory.buffer, outAt, rows)), alone);
  } finally {
    await scan.close();
  }
});
