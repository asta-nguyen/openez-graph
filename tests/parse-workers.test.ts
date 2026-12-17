import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { afterEach, beforeEach, describe, expect, it } from "bun:test";

import { fastTokenCounter } from "../packages/core/src/tokenizer";
import {
  parseTaskBatch,
  type ParseTask,
  type ParseTasksOptions,
} from "../packages/indexer/src/index-workspace";

const FILES: Array<{ path: string; content: string }> = [
  {
    path: "src/app.ts",
    content:
      "export function helper(n: number) {\n  return n * 2;\n}\nexport function add(a: number, b: number) {\n  return helper(a) + b;\n}\n",
  },
  {
    path: "src/big.ts",
    content: Array.from(
      { length: 200 },
      (_, i) => `export function fn${i}() { return helper(${i}); }`,
    ).join("\n"),
  },
  { path: "README.md", content: "# Title\n\nSome text.\n\n## Section\n\nMore text.\n" },
  { path: "config.json", content: JSON.stringify({ a: 1, nested: { b: [1, 2, 3] } }, null, 2) },
  { path: "styles.css", content: "body { color: red; }\n.a { margin: 0; }\n" },
];

let root: string;
let previousWorkers: string | undefined;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "openez-parse-workers-"));
  previousWorkers = process.env.OPENEZ_PARSE_WORKERS;
  for (const file of FILES) {
    const target = path.join(root, file.path);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, file.content);
  }
});

afterEach(() => {
  if (previousWorkers === undefined) delete process.env.OPENEZ_PARSE_WORKERS;
  else process.env.OPENEZ_PARSE_WORKERS = previousWorkers;
  fs.rmSync(root, { recursive: true, force: true });
});

function makeTasks(): ParseTask[] {
  return FILES.map((file) => ({
    id: file.path,
    content: file.content,
    relativePath: file.path,
    absolutePath: path.join(root, file.path),
    sizeBytes: Buffer.byteLength(file.content),
    mtimeMs: 1,
    targetTokens: 64,
    overlapTokens: 8,
    counter: fastTokenCounter,
  }));
}

async function parseInline(tasks: ParseTask[], options: ParseTasksOptions = {}) {
  process.env.OPENEZ_PARSE_WORKERS = "0";
  return parseTaskBatch(tasks, undefined, options);
}

/** Real parse worker entry wrapped with a marker so tests prove it actually loaded. */
function wrapperWorkerEntry(): { entry: string; marker: string } {
  const marker = path.join(root, "worker-ran.txt");
  const entry = path.join(root, "wrapper-worker.ts");
  const workerUrl = pathToFileURL(
    path.resolve(import.meta.dir, "../packages/indexer/src/parse-worker.ts"),
  ).href;
  fs.writeFileSync(
    entry,
    `import fs from "node:fs";\nimport ${JSON.stringify(workerUrl)};\nfs.appendFileSync(${JSON.stringify(marker)}, "ran\\n");\n`,
  );
  return { entry, marker };
}

describe("parseTaskBatch workers", () => {
  it("gives results identical to the inline path", async () => {
    const tasks = makeTasks();
    const inline = await parseInline(tasks);
    const { entry, marker } = wrapperWorkerEntry();
    process.env.OPENEZ_PARSE_WORKERS = "2";
    const progress: number[] = [];
    const workers = await parseTaskBatch(
      tasks,
      (done, total) => {
        expect(total).toBe(tasks.length);
        progress.push(done);
      },
      { workerThreshold: 1, workerEntry: entry },
    );

    // The marker proves the worker entry really ran instead of silent fallback.
    expect(fs.existsSync(marker)).toBe(true);
    expect(workers.size).toBe(tasks.length);
    expect([...workers.entries()]).toEqual([...inline.entries()]);
    expect(progress.at(-1)).toBe(tasks.length);
    expect(progress.every((done, i) => i === 0 || done > progress[i - 1])).toBe(true);
  });

  it("spawns no worker when OPENEZ_PARSE_WORKERS=0", async () => {
    const tasks = makeTasks();
    const marker = path.join(root, "no-worker.txt");
    const entry = path.join(root, "marker-worker.ts");
    fs.writeFileSync(
      entry,
      `import fs from "node:fs";\nfs.writeFileSync(${JSON.stringify(marker)}, "ran");\nimport { parentPort } from "node:worker_threads";\nparentPort?.on("message", () => {});\n`,
    );
    process.env.OPENEZ_PARSE_WORKERS = "0";

    const results = await parseTaskBatch(tasks, undefined, {
      workerThreshold: 1,
      workerEntry: entry,
    });

    expect(fs.existsSync(marker)).toBe(false);
    expect([...results.entries()]).toEqual([...(await parseInline(tasks)).entries()]);
  });

  it("retries a file inline when its parse fails in a worker", async () => {
    const tasks = makeTasks();
    const inline = await parseInline(tasks);
    const entry = path.join(root, "failing-task-worker.ts");
    const indexer = pathToFileURL(
      path.resolve(import.meta.dir, "../packages/indexer/src/index-workspace.ts"),
    ).href;
    fs.writeFileSync(
      entry,
      `import { parentPort } from "node:worker_threads";
import { chunkAndBound } from ${JSON.stringify(indexer)};
parentPort!.on("message", async (task: any) => {
  if (task.relativePath === "src/app.ts") return parentPort!.postMessage({ id: task.id, ok: false });
  parentPort!.postMessage({ id: task.id, ok: true, result: await chunkAndBound(task) });
});
`,
    );
    process.env.OPENEZ_PARSE_WORKERS = "2";

    const results = await parseTaskBatch(tasks, undefined, {
      workerThreshold: 1,
      workerEntry: entry,
    });

    expect([...results.entries()]).toEqual([...inline.entries()]);
  });

  it("falls back inline when the worker fails to load", async () => {
    const tasks = makeTasks();
    const inline = await parseInline(tasks);
    const entry = path.join(root, "broken-worker.ts");
    fs.writeFileSync(entry, `throw new Error("worker boom");\n`);
    process.env.OPENEZ_PARSE_WORKERS = "2";

    const results = await parseTaskBatch(tasks, undefined, {
      workerThreshold: 1,
      workerEntry: entry,
    });

    expect(results.size).toBe(tasks.length);
    expect([...results.entries()]).toEqual([...inline.entries()]);
  });
});
