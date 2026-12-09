import assert from "node:assert/strict";
import { test } from "node:test";
import { instantiateKernel, kernelBytes, WASM_PAGE_BYTES } from "../src/vector-kernel.ts";
import { mergeByScore, nearest } from "../src/vector-select.ts";
import { hashOf, seqOf, VectorTable } from "../src/vector-table.ts";

/** A deterministic pseudo-random sequence, so failures reproduce. */
function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1_664_525) + 1_013_904_223) >>> 0;
    return s / 2 ** 32 - 0.5;
  };
}

function vector(next: () => number, dim: number): Float32Array {
  return Float32Array.from({ length: dim }, next);
}

function blob(v: Float32Array): Uint8Array {
  return new Uint8Array(v.buffer.slice(0));
}

function cosineDistance(a: ArrayLike<number>, b: ArrayLike<number>): number {
  let dot = 0;
  let aa = 0;
  let bb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i]! * b[i]!;
    aa += a[i]! * a[i]!;
    bb += b[i]! * b[i]!;
  }
  return 1 - dot / (Math.sqrt(aa) * Math.sqrt(bb));
}

test("the SIMD kernel computes each row's dot product with the query", () => {
  const next = rng(1);
  for (const [dim, rows] of [[16, 1], [64, 7], [1024, 33], [32, 0]] as const) {
    const memory = new WebAssembly.Memory({ initial: 4 + Math.ceil((rows * dim * 4) / WASM_PAGE_BYTES), maximum: 1024, shared: true });
    const dots = instantiateKernel(memory, 1024);
    const f32 = new Float32Array(memory.buffer);
    const q = vector(next, dim);
    f32.set(q, 0);
    const rowsAt = 16 * 1024;
    const data = vector(next, rows * dim);
    f32.set(data, rowsAt / 4);
    dots(0, rowsAt, dim * 4, rows, dim);
    for (let r = 0; r < rows; r++) {
      let expected = 0;
      for (let i = 0; i < dim; i++) expected += q[i]! * data[r * dim + i]!;
      assert.ok(Math.abs(f32[dim + r]! - expected) < 1e-4, `dim ${dim} row ${r}`);
    }
  }
});

test("the kernel module is valid WebAssembly with one export", () => {
  const module = new WebAssembly.Module(kernelBytes(16));
  assert.ok(module);
  assert.throws(() => instantiateKernel(new WebAssembly.Memory({ initial: 1, maximum: 32, shared: true }), 16));
});

test("nearest keeps the k closest rows, closest first, ties in row order", () => {
  const dist = Float64Array.from([0.5, 0.1, 0.3, 0.1, Infinity, 0.2]);
  assert.deepEqual(nearest(dist, 3), [1, 3, 5]);
  assert.deepEqual(nearest(dist, 10), [1, 3, 5, 2, 0]);
  assert.deepEqual(nearest(dist, 2, [0, 2, 3]), [3, 2]);
  assert.deepEqual(nearest(dist, 0), []);
  assert.deepEqual(nearest(dist, 1, Int32Array.from([4])), []);
  // The heap's root is replaced as nearer rows come.
  const many = Float64Array.from({ length: 200 }, (_, i) => (i * 37) % 101);
  const expected = [...many.keys()].sort((a, b) => many[a]! - many[b]! || a - b).slice(0, 7);
  assert.deepEqual(nearest(many, 7), expected);
});

test("mergeByScore keeps each file at its best score", () => {
  const merged = mergeByScore(
    [
      [{ filepath: "a", score: 0.5 }, { filepath: "b", score: 0.9 }],
      [{ filepath: "a", score: 0.7 }, { filepath: "c", score: 0.1 }, { filepath: "b", score: 0.2 }],
    ],
    2,
  );
  assert.deepEqual(merged, [{ filepath: "b", score: 0.9 }, { filepath: "a", score: 0.7 }]);
});

test("the table answers cosine distances as sqlite-vec defines them", () => {
  const next = rng(2);
  const table = new VectorTable(32, 3);
  const rows = Array.from({ length: 50 }, () => vector(next, 32));
  rows.forEach((v, i) => table.append(`h${i % 7}_${i}`, blob(v)));
  const q = vector(next, 32);
  const dist = table.distances(Array.from(q));
  rows.forEach((v, i) => assert.ok(Math.abs(dist[i]! - cosineDistance(q, v)) < 1e-6));
  assert.equal(table.live, 50);
  assert.deepEqual(table.byHash.get("h3")?.length, 7);
  assert.ok(table.memoryBytes > 0);
});

test("a vector added again replaces the old one, and removed ones stop counting", () => {
  const next = rng(3);
  const table = new VectorTable(16, 4);
  const a = vector(next, 16);
  table.append("x_0", blob(vector(next, 16)));
  table.append("x_1", blob(vector(next, 16)));
  table.append("x_0", blob(a));
  assert.equal(table.live, 2);
  assert.equal(table.size, 3);
  const dist = table.distances(Array.from(a));
  assert.equal(dist[0], Infinity);
  assert.ok(Math.abs(dist[2]!) < 1e-6);
  table.remove("x_1");
  table.remove("missing_9");
  assert.equal(table.live, 1);
  assert.deepEqual([...table.liveIds()], ["x_0"]);
  assert.deepEqual(table.byHash.get("x"), [2]);
  table.remove("x_0");
  assert.equal(table.byHash.has("x"), false);
});

test("the table grows past its first capacity and squeezes out the dead in order", () => {
  const next = rng(4);
  const table = new VectorTable(16, 1);
  const vectors = Array.from({ length: 9000 }, () => vector(next, 16));
  vectors.forEach((v, i) => table.append(`h${i}_0`, blob(v)));
  assert.equal(table.compactIfWorthIt(), false);
  for (let i = 0; i < 9000; i += 2) table.remove(`h${i}_0`);
  assert.equal(table.compactIfWorthIt(), true);
  assert.equal(table.size, 4500);
  assert.equal(table.ids[0], "h1_0");
  const q = vector(next, 16);
  const dist = table.distances(Array.from(q));
  for (let r = 0; r < 4500; r += 499) assert.ok(Math.abs(dist[r]! - cosineDistance(q, vectors[2 * r + 1]!)) < 1e-6);
  assert.deepEqual(table.byHash.get("h1"), [0]);
});

test("the table refuses what it cannot hold", () => {
  assert.throws(() => new VectorTable(10, 1), /multiple of 16/);
  const table = new VectorTable(16, 1);
  assert.throws(() => table.append("a_0", new Uint8Array(8)), /expected 64/);
  assert.throws(() => table.distances([1, 2]), /2 dimensions/);
});

test("hash_seq splits at its last underscore", () => {
  assert.equal(hashOf("abc_12"), "abc");
  assert.equal(seqOf("abc_12"), 12);
  assert.equal(hashOf("a_b_3"), "a_b");
});

test("similarities give one content's chunks, in sequence order, as cosines", () => {
  const next = rng(5);
  const table = new VectorTable(32, 4);
  const rows = [vector(next, 32), vector(next, 32), vector(next, 32)];
  table.append("h_1", blob(rows[1]!));
  table.append("other_0", blob(vector(next, 32)));
  table.append("h_0", blob(rows[0]!));
  table.append("h_2", blob(rows[2]!));
  table.remove("h_2");
  const q = vector(next, 32);
  const sims = table.similarities(Array.from(q), "h");
  assert.deepEqual(sims.map((s) => s.seq), [0, 1]);
  sims.forEach((s) => assert.ok(Math.abs(s.sim - (1 - cosineDistance(q, rows[s.seq]!))) < 1e-6));
  assert.deepEqual(table.similarities(Array.from(q), "missing"), []);
});
