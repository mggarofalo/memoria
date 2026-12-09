import { instantiateKernel, WASM_PAGE_BYTES, type Dots } from "./vector-kernel.ts";

/** The slice of a better-sqlite3 connection the table reads through. */
export interface TableDb {
  prepare(sql: string): {
    get(...params: unknown[]): unknown;
    all(...params: unknown[]): unknown[];
    iterate(...params: unknown[]): IterableIterator<unknown>;
  };
  exec(sql: string): unknown;
}

/** A shared wasm32 memory holds at most 4 GiB: 65,536 pages. */
export const MAX_PAGES = 65_536;
const MAX_BYTES = MAX_PAGES * WASM_PAGE_BYTES;
/** Room left for rows embedded after the load, before the memory has to grow. */
const HEADROOM = 1.25;
const MIN_SPARE_ROWS = 4096;

/**
 * Every vector of `vectors_vec`, held in a shared WebAssembly memory (off the V8 heap) in
 * the order sqlite-vec returns them, with each row's id, `hash_seq`, and inverse norm.
 * Rows are only appended; a vector deleted from the index is marked dead, and the dead are
 * squeezed out once they pile up.
 *
 * Memory layout, all 16-byte aligned: [query: dim floats][dot products: maxRows floats][rows].
 */
export class VectorTable {
  readonly dim: number;
  private readonly memory: WebAssembly.Memory;
  private readonly dots: Dots;
  private readonly outAt: number;
  private readonly rowsAt: number;
  private readonly rowBytes: number;
  private readonly maxRows: number;
  private f32: Float32Array;
  private capacity: number;
  /** Rows in use, the dead among them. */
  size = 0;
  private deadCount = 0;
  ids: string[] = [];
  private invNorm: number[] = [];
  dead: Uint8Array;
  private readonly byId = new Map<string, number>();
  /** Live rows per content hash, which is what documents point at. */
  readonly byHash = new Map<string, number[]>();
  /** The highest `vectors_vec_rowids` rowid loaded: anything above it is new. */
  lastRowid = 0;

  /** `kernel` makes the scan over the table's memory: one thread's by default, or a split one (src/vector-scan.ts). */
  constructor(dim: number, expectedRows: number, kernel: (memory: WebAssembly.Memory, maxPages: number) => Dots = instantiateKernel) {
    if (dim <= 0 || dim % 16 !== 0) throw new Error(`vector dimension ${dim} is not a positive multiple of 16`);
    this.dim = dim;
    this.rowBytes = dim * 4;
    this.maxRows = Math.floor((MAX_BYTES - this.rowBytes) / (this.rowBytes + 4)) - 16;
    this.outAt = this.rowBytes;
    this.rowsAt = align16(this.outAt + this.maxRows * 4);
    this.capacity = Math.min(this.maxRows, Math.max(Math.ceil(expectedRows * HEADROOM), expectedRows + MIN_SPARE_ROWS));
    this.memory = new WebAssembly.Memory({ initial: this.pagesFor(this.capacity), maximum: MAX_PAGES, shared: true });
    this.f32 = new Float32Array(this.memory.buffer);
    this.dots = kernel(this.memory, MAX_PAGES);
    this.dead = new Uint8Array(this.capacity);
  }

  /** Bytes the vectors occupy, which live outside the V8 heap. */
  get memoryBytes(): number {
    return this.memory.buffer.byteLength;
  }

  get live(): number {
    return this.size - this.deadCount;
  }

  private pagesFor(rows: number): number {
    return Math.ceil((this.rowsAt + rows * this.rowBytes) / WASM_PAGE_BYTES);
  }

  private grow(): void {
    if (this.capacity >= this.maxRows) throw new Error(`the vector index is full: ${this.maxRows} rows of ${this.dim} dimensions fill 4 GiB`);
    const capacity = Math.min(this.maxRows, Math.ceil(this.capacity * HEADROOM) + MIN_SPARE_ROWS);
    this.memory.grow(this.pagesFor(capacity) - this.memory.buffer.byteLength / WASM_PAGE_BYTES);
    this.f32 = new Float32Array(this.memory.buffer);
    const dead = new Uint8Array(capacity);
    dead.set(this.dead);
    this.dead = dead;
    this.capacity = capacity;
  }

  /** Add a vector, given as the raw float32 blob sqlite-vec stores. A row with the same id dies. */
  append(id: string, blob: Uint8Array): void {
    if (blob.byteLength !== this.rowBytes) throw new Error(`vector ${id} has ${blob.byteLength} bytes, expected ${this.rowBytes}`);
    const previous = this.byId.get(id);
    if (previous !== undefined) this.kill(previous);
    if (this.size === this.capacity) this.grow();
    const r = this.size++;
    const at = this.rowsAt + r * this.rowBytes;
    new Uint8Array(this.memory.buffer, at, this.rowBytes).set(blob);
    this.invNorm[r] = inverseNorm(this.f32, at / 4, this.dim);
    this.ids[r] = id;
    this.dead[r] = 0;
    this.byId.set(id, r);
    pushTo(this.byHash, hashOf(id), r);
  }

  /** Mark the row of `id` dead, if there is one. */
  remove(id: string): void {
    const r = this.byId.get(id);
    if (r !== undefined) this.kill(r);
  }

  private kill(r: number): void {
    this.dead[r] = 1;
    this.deadCount++;
    const id = this.ids[r]!;
    this.byId.delete(id);
    const rows = this.byHash.get(hashOf(id));
    const at = rows?.indexOf(r) ?? -1;
    if (rows && at >= 0) rows.splice(at, 1);
    if (rows && rows.length === 0) this.byHash.delete(hashOf(id));
  }

  /** The ids of the live rows. */
  liveIds(): IterableIterator<string> {
    return this.byId.keys();
  }

  /** Squeeze out dead rows once they are a large share, keeping the order of the rest. */
  compactIfWorthIt(): boolean {
    if (this.deadCount < Math.max(MIN_SPARE_ROWS, this.size / 8)) return false;
    let w = 0;
    for (let r = 0; r < this.size; r++) {
      if (this.dead[r]) continue;
      if (w !== r) this.moveRow(r, w);
      w++;
    }
    this.size = w;
    this.deadCount = 0;
    this.ids.length = w;
    this.invNorm.length = w;
    this.dead.fill(0);
    this.reindex();
    return true;
  }

  private moveRow(from: number, to: number): void {
    const words = this.dim;
    const src = (this.rowsAt + from * this.rowBytes) / 4;
    this.f32.copyWithin((this.rowsAt + to * this.rowBytes) / 4, src, src + words);
    this.ids[to] = this.ids[from]!;
    this.invNorm[to] = this.invNorm[from]!;
  }

  private reindex(): void {
    this.byId.clear();
    this.byHash.clear();
    for (let r = 0; r < this.size; r++) {
      this.byId.set(this.ids[r]!, r);
      pushTo(this.byHash, hashOf(this.ids[r]!), r);
    }
  }

  /**
   * Cosine distance from `query` to every row, as sqlite-vec defines it: 1 − a·b / (|a||b|).
   * Dead rows come out as Infinity.
   */
  distances(query: ArrayLike<number>): Float64Array {
    if (query.length !== this.dim) throw new Error(`query has ${query.length} dimensions, the index ${this.dim}`);
    const q = this.f32.subarray(0, this.dim);
    q.set(query);
    const qInv = inverseNorm(this.f32, 0, this.dim);
    this.dots(0, this.rowsAt, this.outAt, this.size, this.dim);
    const out = this.f32.subarray(this.outAt / 4, this.outAt / 4 + this.size);
    const dist = new Float64Array(this.size);
    for (let r = 0; r < this.size; r++) dist[r] = this.dead[r] ? Infinity : 1 - out[r]! * qInv * this.invNorm[r]!;
    return dist;
  }

  /**
   * Cosine similarity of `query` to each live chunk of the content `hash`, by sequence number.
   * A handful of rows, so plain JS rather than the kernel's full scan.
   */
  similarities(query: ArrayLike<number>, hash: string): { seq: number; sim: number }[] {
    let qq = 0;
    for (let i = 0; i < this.dim; i++) qq += query[i]! * query[i]!;
    const qInv = qq > 0 ? 1 / Math.sqrt(qq) : 0;
    const out = (this.byHash.get(hash) ?? []).map((r) => {
      const at = (this.rowsAt + r * this.rowBytes) / 4;
      let dot = 0;
      for (let i = 0; i < this.dim; i++) dot += this.f32[at + i]! * query[i]!;
      return { seq: seqOf(this.ids[r]!), sim: dot * qInv * this.invNorm[r]! };
    });
    return out.sort((a, b) => a.seq - b.seq);
  }

  /** Each live chunk of the content `hash`, as a unit vector, by sequence number. */
  unitRows(hash: string): { seq: number; vector: Float64Array }[] {
    const out = (this.byHash.get(hash) ?? []).map((r) => {
      const at = (this.rowsAt + r * this.rowBytes) / 4;
      const inv = this.invNorm[r]!;
      const vector = new Float64Array(this.dim);
      for (let i = 0; i < this.dim; i++) vector[i] = this.f32[at + i]! * inv;
      return { seq: seqOf(this.ids[r]!), vector };
    });
    return out.sort((a, b) => a.seq - b.seq);
  }
}

function align16(n: number): number {
  return Math.ceil(n / 16) * 16;
}

function inverseNorm(f32: Float32Array, at: number, dim: number): number {
  let s = 0;
  for (let i = 0; i < dim; i++) s += f32[at + i]! * f32[at + i]!;
  return s > 0 ? 1 / Math.sqrt(s) : 0;
}

function pushTo(map: Map<string, number[]>, key: string, value: number): void {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
}

/** `hash_seq` is the content hash, an underscore, and the chunk's sequence number. */
export function hashOf(id: string): string {
  return id.slice(0, id.lastIndexOf("_"));
}

export function seqOf(id: string): number {
  return Number(id.slice(id.lastIndexOf("_") + 1));
}
