/**
 * A helper of the split vector scan (src/vector-scan.ts starts it). It runs the kernel over
 * the range of rows its slot of the control block names, marks the slot done, and waits for
 * the next range.
 */
import { workerData } from "node:worker_threads";
import { instantiateKernel } from "./vector-kernel.ts";
import { DONE, FAILED, FIELDS, IDLE, WORK, type VectorScanData } from "./vector-scan.ts";

const { memory, maxPages, control, slot } = workerData as VectorScanData;
const dots = instantiateKernel(memory, maxPages);
const state = new Int32Array(control);
const args = new Uint32Array(control);
const at = slot * FIELDS;

Atomics.store(state, at, IDLE);
for (;;) {
  let now: number;
  while ((now = Atomics.load(state, at)) !== WORK) Atomics.wait(state, at, now);
  let outcome = DONE;
  try {
    dots(args[at + 1]!, args[at + 2]!, args[at + 3]!, args[at + 4]!, args[at + 5]!);
  } catch {
    outcome = FAILED;
  }
  Atomics.store(state, at, outcome);
  Atomics.notify(state, at);
}
