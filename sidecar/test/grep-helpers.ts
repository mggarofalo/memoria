import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { spawnRipgrep } from "../src/ripgrep.ts";
import type { FakeCollection, FakeDoc } from "./fake-backend.ts";
import { tempDir } from "./helpers.ts";

/** The `rg` on PATH. */
export const realRg = spawnRipgrep();

function hasRg(): boolean {
  try {
    execFileSync("rg", ["--version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

/**
 * Tests of the real binary skip, saying so, on a machine without it. CI's sidecar job installs
 * it in a step of its own, which fails the job if it cannot.
 */
export const skipWithoutRg: string | false = hasRg() ? false : "rg is not installed; the sidecar's CI job runs these";

export function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

export interface CorpusFile {
  collection: string;
  path: string;
  body: string;
  /** Leave the file off the disk, as when it was deleted after the index listed it. */
  missing?: boolean;
}

/** Writes the files under a temp folder, one root per collection, and describes them as the index would. */
export async function writeCorpus(files: readonly CorpusFile[]): Promise<{ dir: string; collections: FakeCollection[]; docs: FakeDoc[] }> {
  const dir = await tempDir("memoria-grep-");
  const names = [...new Set(files.map((f) => f.collection))];
  const collections = names.map((name) => ({ name, root: path.join(dir, name) }));
  for (const c of collections) mkdirSync(c.root, { recursive: true });
  for (const f of files) {
    if (f.missing) continue;
    const file = path.join(dir, f.collection, f.path);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, f.body);
  }
  return { dir, collections, docs: files.map((f) => ({ collection: f.collection, path: f.path, body: f.body, hash: sha256(f.body) })) };
}
