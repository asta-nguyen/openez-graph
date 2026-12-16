import { parentPort } from "node:worker_threads";

import { fastTokenCounter } from "@openez-graph/core";

import { chunkAndBound, type ParseWorkerTask } from "./index-workspace";

// Worker entry for parseTaskBatch: parse files with the same chunkDocument +
// boundChunks logic as the main thread and send results back. A failed parse is
// reported as `ok: false`; the main thread retries that file inline.
if (parentPort) {
  const port = parentPort;
  port.on("message", async (task: ParseWorkerTask) => {
    try {
      const result = await chunkAndBound(task, fastTokenCounter);
      port.postMessage({ id: task.id, ok: true, result });
    } catch {
      port.postMessage({ id: task.id, ok: false });
    }
  });
}
