import { appendFileSync, existsSync, readFileSync } from "node:fs";

export function readJsonl<T>(file: string): T[] {
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8").split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l) as T);
}

export function appendJsonl(file: string, record: unknown): void {
  appendFileSync(file, `${JSON.stringify(record)}\n`);
}
