/**
 * The judge's transport: one `claude -p` call per prompt, with no tools, no MCP servers,
 * no settings and no saved session, so the passages go only to the provider that already
 * reads these transcripts and the judge's own transcripts never land in the corpus.
 */
import { spawn } from "node:child_process";
import type { JudgeCall } from "./judging.ts";

export function claudeCall(model: string): JudgeCall {
  return (prompt) =>
    new Promise((resolve, reject) => {
      const args = ["-p", "--model", model, "--tools", "", "--strict-mcp-config", "--no-session-persistence", "--disable-slash-commands", "--setting-sources", "", "--output-format", "text"];
      const child = spawn("claude", args, { stdio: ["pipe", "pipe", "pipe"] });
      let out = "";
      let err = "";
      child.stdout.on("data", (d: Buffer) => (out += d.toString()));
      child.stderr.on("data", (d: Buffer) => (err += d.toString()));
      child.on("error", reject);
      child.on("close", (code) => (code === 0 ? resolve(out) : reject(new Error(`claude exited ${code}: ${err.slice(-300)}`))));
      child.stdin.end(prompt);
    });
}
