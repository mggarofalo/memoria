/**
 * A pass-through proxy in front of the worker's rerank llama-server, so the latency
 * benchmark can see how a rerank splits into tokenizing and scoring without any
 * change to the worker:
 *
 *   node bench/llama-tap.ts --upstream http://127.0.0.1:28395 --port 28396 --log tap.jsonl
 *
 * then start the worker with `MEMORIA_WORKER_RERANK_URL=http://127.0.0.1:28396`, and
 * give bench/latency.ts `--tap-log tap.jsonl`. Each call is one JSON line: its path,
 * its start and end in epoch milliseconds, and for /completion the prompt tokens and
 * prompt time llama-server reports. Bodies pass through untouched.
 */
import { appendFileSync } from "node:fs";
import http from "node:http";
import { performance } from "node:perf_hooks";
import { parseArgs } from "node:util";
import { completionTimings, type TapEvent } from "./latency-core.ts";

const epochNow = (): number => performance.timeOrigin + performance.now();

function eventFor(path: string, start: number, body: Buffer): TapEvent {
  let timings = { promptTokens: 0, promptMs: 0 };
  if (path === "/completion") {
    try {
      timings = completionTimings(JSON.parse(body.toString("utf8")));
    } catch {
      // A body that is not JSON is an error response, and carries no timings.
    }
  }
  return { path, start, end: epochNow(), ...timings };
}

export async function startTap(upstream: URL, port: number, onEvent: (event: TapEvent) => void, host = "127.0.0.1"): Promise<http.Server> {
  const server = http.createServer((req, res) => {
    const start = epochNow();
    const path = (req.url ?? "/").split("?")[0]!;
    const forward = http.request({ host: upstream.hostname, port: upstream.port, method: req.method, path: req.url, headers: req.headers }, (upstreamRes) => {
      res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.headers);
      const chunks: Buffer[] = [];
      upstreamRes.on("data", (chunk: Buffer) => {
        chunks.push(chunk);
        res.write(chunk);
      });
      upstreamRes.on("end", () => {
        onEvent(eventFor(path, start, Buffer.concat(chunks)));
        res.end();
      });
    });
    forward.on("error", () => {
      res.writeHead(502);
      res.end();
    });
    req.pipe(forward);
  });
  server.keepAliveTimeout = 60_000;
  await new Promise<void>((resolve) => server.listen(port, host, resolve));
  return server;
}

if (import.meta.main) {
  const { values } = parseArgs({ options: { upstream: { type: "string" }, port: { type: "string" }, log: { type: "string" } } });
  if (!values.upstream || !values.port || !values.log) {
    console.error("Usage: node bench/llama-tap.ts --upstream <llama-server url> --port <port> --log <file>");
    process.exit(2);
  }
  const log = values.log;
  await startTap(new URL(values.upstream), Number(values.port), (event) => appendFileSync(log, `${JSON.stringify(event)}\n`, "utf8"));
  console.error(`tap on 127.0.0.1:${values.port} -> ${values.upstream}, logging to ${log}`);
}
