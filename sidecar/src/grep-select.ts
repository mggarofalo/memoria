import path from "node:path";
import { documentInstant, matchesFilters, type MetadataIndex, type SearchFilters } from "./metadata.ts";
import { matchesGlob } from "./multi-get.ts";
import type { DocumentRef, QmdBackend } from "./store.ts";

/**
 * Which files a grep reads. They come from the index, not a walk of the folders, so every hit
 * is a document `get` can serve, QMD's ignore rules hold, and nothing the sidecar keeps beside
 * the documents (temporary files, `.memoria-root`) is ever searched.
 */

export interface GrepTarget {
  ref: DocumentRef;
  /** `collection/path`, as search and `get` name it. */
  file: string;
  /** Where it is on disk. */
  diskPath: string;
}

export interface Selection {
  collections: readonly string[];
  /** Globs in the restricted grammar; a document matching any of them is kept. Empty keeps all. */
  globs: readonly string[];
  filters: SearchFilters | undefined;
}

/**
 * The active documents selected, newest first by their frontmatter date, then by path. A file
 * that two collections index (one root inside another, or two over one root) is searched once,
 * as the first of its documents in that order.
 */
export async function selectTargets(backend: QmdBackend, metadata: MetadataIndex, selection: Selection): Promise<GrepTarget[]> {
  const roots = new Map((await backend.listCollections()).map((c) => [c.name, c.pwd]));
  const targets: Array<GrepTarget & { instant: number }> = [];
  for (const ref of await backend.listDocumentRefs(selection.collections)) {
    const root = roots.get(ref.collection);
    const file = `${ref.collection}/${ref.path}`;
    if (!root || !selected(ref, file, metadata, selection)) continue;
    const diskPath = insideRoot(root, ref.path);
    if (diskPath === null) continue;
    targets.push({ ref, file, diskPath, instant: instantOf(metadata, file) });
  }
  targets.sort((a, b) => b.instant - a.instant || (a.file < b.file ? 1 : a.file > b.file ? -1 : 0));
  const seen = new Set<string>();
  return targets.filter((t) => !seen.has(t.diskPath) && seen.add(t.diskPath)).map(({ ref, file, diskPath }) => ({ ref, file, diskPath }));
}

function selected(ref: DocumentRef, file: string, metadata: MetadataIndex, selection: Selection): boolean {
  if (selection.globs.length > 0 && !selection.globs.some((glob) => matchesGlob(glob, ref))) return false;
  return selection.filters === undefined || matchesFilters(metadata.get(file), selection.filters);
}

/** Undated documents sort last. */
function instantOf(metadata: MetadataIndex, file: string): number {
  const meta = metadata.get(file);
  return (meta && documentInstant(meta)) ?? Number.NEGATIVE_INFINITY;
}

/** The index holds paths relative to the root. One that would leave it is not searched. */
export function insideRoot(root: string, relative: string): string | null {
  const resolved = path.resolve(root, relative);
  const back = path.relative(path.resolve(root), resolved);
  const leaves = back === ".." || back.startsWith(`..${path.sep}`) || path.isAbsolute(back);
  return back === "" || leaves ? null : resolved;
}
