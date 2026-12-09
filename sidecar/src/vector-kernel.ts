/**
 * The dot-product kernel of the in-memory vector index (src/vector-index.ts): a tiny
 * WebAssembly module, assembled here byte by byte so the sidecar needs no toolchain to build
 * it, that uses 128-bit SIMD to compute one query's dot product with a run of rows.
 *
 * It works on a shared `WebAssembly.Memory`, which lives outside the V8 heap, so the vectors
 * neither count against the sidecar's heap limit nor move under the garbage collector, and
 * every scan thread reads the same copy.
 *
 * `dots(query, rows, out, count, dim)`: for r in [0, count), out[r] = Σ_i query[i]·rows[r·dim + i],
 * where every argument but `count` and `dim` is a byte offset into the memory, `dim` is a
 * multiple of 16 and the offsets are 16-byte aligned.
 */

const PAGE = 65_536;

/** Unsigned LEB128, as the binary format writes every integer here. */
function leb(n: number): number[] {
  const out: number[] = [];
  do {
    let byte = n & 0x7f;
    n >>>= 7;
    if (n !== 0) byte |= 0x80;
    out.push(byte);
  } while (n !== 0);
  return out;
}

function section(id: number, body: number[]): number[] {
  return [id, ...leb(body.length), ...body];
}

function name(s: string): number[] {
  const bytes = [...Buffer.from(s, "utf8")];
  return [...leb(bytes.length), ...bytes];
}

const I32 = 0x7f;
const V128 = 0x7b;
// Opcodes, from the WebAssembly core and SIMD specifications.
const op = {
  block: [0x02, 0x40],
  loop: [0x03, 0x40],
  end: [0x0b],
  br: (d: number) => [0x0c, d],
  brIf: (d: number) => [0x0d, d],
  get: (i: number) => [0x20, i],
  set: (i: number) => [0x21, i],
  i32: (n: number) => [0x41, ...sleb(n)],
  i32Add: [0x6a],
  i32Mul: [0x6c],
  i32Shl: [0x74],
  i32GeU: [0x4f],
  i32LtU: [0x49],
  f32Add: [0x92],
  f32Store: [0x38, 0x02, 0x00],
  v128Load: (offset: number) => [0xfd, 0x00, 0x04, ...leb(offset)],
  v128Zero: [0xfd, 0x0c, ...new Array<number>(16).fill(0)],
  f32x4Add: [0xfd, 0xe4, 0x01],
  f32x4Mul: [0xfd, 0xe6, 0x01],
  lane: (l: number) => [0xfd, 0x1f, l],
};

/** Signed LEB128, for i32.const. */
function sleb(n: number): number[] {
  const out: number[] = [];
  for (;;) {
    const byte = n & 0x7f;
    n >>= 7;
    if ((n === 0 && (byte & 0x40) === 0) || (n === -1 && (byte & 0x40) !== 0)) {
      out.push(byte);
      return out;
    }
    out.push(byte | 0x80);
  }
}

// Parameters 0..4: query, rows, out, count, dim. Locals: 5 r, 6 i, 7 bytes per row, 8..11 accumulators.
const [Q, ROWS, OUT, COUNT, DIM, R, I, ROW_BYTES, A0, A1, A2, A3] = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11];

/** a += load(rows + i + off) * load(query + i + off), for one accumulator. */
function madd(acc: number, offset: number): number[] {
  return [...op.get(acc), ...op.get(ROWS), ...op.get(I), ...op.i32Add, ...op.v128Load(offset), ...op.get(Q), ...op.get(I), ...op.i32Add, ...op.v128Load(offset), ...op.f32x4Mul, ...op.f32x4Add, ...op.set(acc)];
}

function body(): number[] {
  const zero = (acc: number) => [...op.v128Zero, ...op.set(acc)];
  const sumLanes = (acc: number) => [...op.get(acc), ...op.lane(0), ...op.get(acc), ...op.lane(1), ...op.f32Add, ...op.get(acc), ...op.lane(2), ...op.f32Add, ...op.get(acc), ...op.lane(3), ...op.f32Add];
  const inner = [
    ...op.loop,
    ...madd(A0, 0), ...madd(A1, 16), ...madd(A2, 32), ...madd(A3, 48),
    ...op.get(I), ...op.i32(64), ...op.i32Add, ...op.set(I),
    ...op.get(I), ...op.get(ROW_BYTES), ...op.i32LtU, ...op.brIf(0),
    ...op.end,
  ];
  const outer = [
    ...op.block, ...op.loop,
    ...op.get(R), ...op.get(COUNT), ...op.i32GeU, ...op.brIf(1),
    ...zero(A0), ...zero(A1), ...zero(A2), ...zero(A3),
    ...op.i32(0), ...op.set(I),
    ...inner,
    // out[r] = sum of lanes of (a0 + a1) + (a2 + a3)
    ...op.get(OUT), ...op.get(R), ...op.i32(2), ...op.i32Shl, ...op.i32Add,
    ...op.get(A0), ...op.get(A1), ...op.f32x4Add, ...op.get(A2), ...op.get(A3), ...op.f32x4Add, ...op.f32x4Add, ...op.set(A0),
    ...sumLanes(A0),
    ...op.f32Store,
    ...op.get(ROWS), ...op.get(ROW_BYTES), ...op.i32Add, ...op.set(ROWS),
    ...op.get(R), ...op.i32(1), ...op.i32Add, ...op.set(R),
    ...op.br(0),
    ...op.end, ...op.end,
  ];
  const prologue = [...op.get(DIM), ...op.i32(4), ...op.i32Mul, ...op.set(ROW_BYTES)];
  const locals = [2, 3, I32, 4, V128]; // two groups: 3 × i32 (r, i, rowBytes), 4 × v128
  const code = [...locals, ...prologue, ...outer, ...op.end];
  return [...leb(code.length), ...code];
}

/** The module's bytes. It imports its memory as env.memory: shared, at most `maxPages`. */
export function kernelBytes(maxPages: number): Uint8Array {
  const type = section(1, [1, 0x60, 5, I32, I32, I32, I32, I32, 0]);
  const imports = section(2, [1, ...name("env"), ...name("memory"), 0x02, 0x03, ...leb(1), ...leb(maxPages)]);
  const funcs = section(3, [1, 0]);
  const exports = section(7, [1, ...name("dots"), 0x00, 0]);
  const code = section(10, [1, ...body()]);
  return new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, ...type, ...imports, ...funcs, ...exports, ...code]);
}

export type Dots = (query: number, rows: number, out: number, count: number, dim: number) => void;

/** Instantiate the kernel on `memory`, which must be shared and allow at most `maxPages`. */
export function instantiateKernel(memory: WebAssembly.Memory, maxPages: number): Dots {
  const module = new WebAssembly.Module(kernelBytes(maxPages));
  const instance = new WebAssembly.Instance(module, { env: { memory } });
  return instance.exports.dots as Dots;
}

export const WASM_PAGE_BYTES = PAGE;
