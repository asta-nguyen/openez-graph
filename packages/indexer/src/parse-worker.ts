import { parentPort } from "node:worker_threads";

import { fastTokenCounter } from "@openez-graph/core";

import { chunkAndBound, type ParseWorkerTask } from "./index-workspace";

// Worker entry for parseTaskBatch: parse files with the same chunkDocument +
// boundChunks logic as the main thread and send results back. Parse errors are
// reported as messages so the main thread can rethrow them like inline parse.
if (parentPort) {
  const port = parentPort;
  port.on("message", async (task: ParseWorkerTask) => {
    try {
      const result = await chunkAndBound(task, fastTokenCounter);
      port.postMessage({ id: task.id, ok: true, result });
    } catch (error) {
      const err = error instanceof Error ? error : new Error(String(error));
      port.postMessage({
        id: task.id,
        ok: false,
        error: { name: err.name, message: err.message, stack: err.stack },
      });
    }
  });
}
