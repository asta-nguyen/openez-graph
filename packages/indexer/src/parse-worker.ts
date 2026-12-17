import { parentPort } from "node:worker_threads";

import { fastTokenCounter } from "@openez-graph/core";

import { chunkAndBound, finishNativeParse, type ParseWorkerTask } from "./index-workspace";

// Worker entry for parseTaskBatch: parse files (or finish a native parse) with the same
// code as the main thread and send results back. A failed parse is
// reported as `ok: false`; the main thread retries that file inline.
/** Run a full, synchronous garbage collection when the runtime offers one (Bun does). */
function collectGarbage(): void {
  const bun = (globalThis as { Bun?: { gc?: (force: boolean) => void } }).Bun;
  bun?.gc?.(true);
}

if (parentPort) {
  const port = parentPort;
  port.on("message", async (task: ParseWorkerTask) => {
    let reply: { id: string; ok: boolean; result?: unknown };
    try {
      const result = task.native
        ? finishNativeParse(task, task.native, fastTokenCounter)
        : await chunkAndBound(task, fastTokenCounter);
      reply = { id: task.id, ok: true, result };
    } catch {
      reply = { id: task.id, ok: false };
    }
    // A large file's AST is garbage now, whether the parse worked or not, but the garbage
    // collector may leave it on this worker's heap for a while. The pool lets the next large
    // file start as soon as this one replies, so collect first: otherwise the two ASTs still
    // add up in memory.
    if (task.large) collectGarbage();
    port.postMessage(reply);
  });
}
