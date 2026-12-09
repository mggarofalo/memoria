import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import { isMainThread, workerData } from "node:worker_threads";

/**
 * Preloaded (`--import`) into a sidecar by test/integration-scan-thread.test.ts, to hold its
 * scan open in the middle until the scan is asked to stop, so a test can stop it mid-scan
 * without racing it. Scan threads inherit the flag, so it runs there too; only there does it act.
 *
 * Just before the scan reads the document named `MEMORIA_TEST_HOLD_AT`, it creates the file
 * `MEMORIA_TEST_HOLD_MARKER`, then waits on the thread's stop flag (src/scan.ts). The documents
 * before it are scanned and their groups stand; once asked to stop, the read goes on and the scan stops after that
 * document, as it would anywhere. It hooks QMD's scan where it reads each file (`readFileSync`
 * in its store.js): if QMD stops reading that way, the marker never appears and the test says so.
 */
const target = process.env.MEMORIA_TEST_HOLD_AT;
const marker = process.env.MEMORIA_TEST_HOLD_MARKER;
const stop = (workerData as { stop?: unknown } | null)?.stop;
if (!isMainThread && target && marker && stop instanceof Int32Array) {
  const read = fs.readFileSync;
  let held = false;
  fs.readFileSync = ((file: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
    if (!held && typeof file === "string" && path.basename(file) === target) {
      held = true;
      fs.writeFileSync(marker, "");
      while (Atomics.load(stop, 0) === 0) Atomics.wait(stop, 0, 0, 50);
    }
    return (read as (...a: unknown[]) => unknown)(file, ...rest);
  }) as typeof fs.readFileSync;
  syncBuiltinESMExports();
}
