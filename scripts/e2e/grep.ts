/**
 * From grep to get, through the CLI, a real API and a real sidecar with its rg: a match's file and line are where
 * `memoria get` finds the same text. Where the sidecar has no rg, as in the process layout on a runner without one,
 * it says NOT RUN; the compose layout runs the sidecar's image, which has it.
 */
import type { CliResult, Harness } from "./harness.ts";
import { forceIndex, SAFE } from "./ingest.ts";

const NEEDLE = "ECONNRESET: e2e grep needle";

function brief(result: CliResult): string {
  return (result.out + result.err).slice(0, 400);
}

/** A body that is not the readiness report means no, so it cannot stop the rest of the run. */
async function sidecarCanGrep(h: Harness): Promise<boolean> {
  const ready = await h.sidecar("GET", "/ready");
  try {
    return (JSON.parse(ready.text) as { grep?: { available?: boolean } } | null)?.grep?.available === true;
  } catch {
    return false;
  }
}

/** Runs against a server started with INGEST_SERVER. */
export async function grep(h: Harness, writer: string, reader: string): Promise<void> {
  if (!(await sidecarCanGrep(h))) {
    console.log("NOT RUN grep: every check (the sidecar has no usable rg here; the compose layout's image has one)");
    return;
  }
  const body = ["# Grep", "", "first line", `the call failed with ${NEEDLE} after foo.bar(1)`, "last line", ""].join("\n");
  const stored = await fetch(`${h.apiUrl}/v1/documents`, {
    method: "POST",
    headers: { authorization: `Bearer ${writer}`, "content-type": "application/json" },
    body: JSON.stringify({ collection: SAFE, source: "grep", sourceId: "needle", updated: "2026-03-10T00:00:00Z", body }),
  });
  h.check("grep: the document to find is stored", stored.status === 202, await stored.text());
  await forceIndex({ h });

  const found = h.memoria(["grep", "-F", NEEDLE, "--collection", SAFE], { key: reader });
  const first = /^(.+?):(\d+): (.*)$/m.exec(found.out);
  h.check("grep: a literal with regex characters is found, as file:line: text", found.code === 0 && first !== null && first[3]!.includes(NEEDLE), brief(found));
  if (first) {
    const [, file, line] = first;
    const read = h.memoria(["get", file!, "--from-line", line!, "--max-lines", "1"], { key: reader });
    h.check("grep: get at the match's file and line shows the matching text", read.code === 0 && read.out.includes(NEEDLE), brief(read));
  }

  const json = h.memoria(["grep", "foo\\.bar\\(", "--collection", SAFE, "--format", "json"], { key: reader });
  const parsed = json.code === 0 ? (JSON.parse(json.out) as { matches: Array<{ stale: boolean; text: string }> }) : { matches: [] };
  h.check("grep: a regex is found, and fresh after the scan", parsed.matches.length === 1 && parsed.matches[0]!.stale === false && parsed.matches[0]!.text.includes("foo.bar(1)"), brief(json));

  const none = h.memoria(["grep", "-F", "no document holds this e2e string", "--collection", SAFE], { key: reader });
  h.check("grep: no match exits 4", none.code === 4, brief(none));
  const backreference = h.memoria(["grep", "(a)\\1", "--collection", SAFE], { key: reader });
  h.check("grep: a backreference is refused by the real rg, exit 2", backreference.code === 2 && backreference.err.includes("Invalid pattern"), brief(backreference));
}
