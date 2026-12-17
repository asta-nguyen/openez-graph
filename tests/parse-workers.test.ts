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

describe("parseTaskBatch large files", () => {
  /** Tasks with three files over 2,000 bytes and six small ones. */
  function mixedTasks(): ParseTask[] {
    const files = [
      ...[0, 1, 2].map((n) => ({
        path: `src/large${n}.ts`,
        content: Array.from(
          { length: 80 },
          (_, i) => `export function large${n}_${i}() { return ${i}; }`,
        ).join("\n"),
      })),
      ...[0, 1, 2, 3, 4, 5].map((n) => ({
        path: `src/small${n}.ts`,
        content: `export function small${n}() { return ${n}; }\n`,
      })),
    ];
    return files.map((file) => {
      const absolutePath = path.join(root, file.path);
      fs.mkdirSync(path.dirname(absolutePath), { recursive: true });
      fs.writeFileSync(absolutePath, file.content);
      return {
        id: file.path,
        content: file.content,
        relativePath: file.path,
        absolutePath,
        sizeBytes: Buffer.byteLength(file.content),
        mtimeMs: 1,
        targetTokens: 64,
        overlapTokens: 8,
        counter: fastTokenCounter,
      };
    });
  }

  /** A worker that logs when each parse starts and ends, holding each one for a while. */
  function loggingWorkerEntry(log: string): string {
    const entry = path.join(root, "logging-worker.ts");
    const indexer = pathToFileURL(
      path.resolve(import.meta.dir, "../packages/indexer/src/index-workspace.ts"),
    ).href;
    fs.writeFileSync(
      entry,
      `import fs from "node:fs";
import { parentPort } from "node:worker_threads";
import { chunkAndBound } from ${JSON.stringify(indexer)};
parentPort!.on("message", async (task: any) => {
  fs.appendFileSync(${JSON.stringify(log)}, "start " + task.relativePath + "\\n");
  await new Promise((resolve) => setTimeout(resolve, 60));
  const result = await chunkAndBound(task);
  fs.appendFileSync(${JSON.stringify(log)}, "end " + task.relativePath + "\\n");
  parentPort!.postMessage({ id: task.id, ok: true, result });
});
`,
    );
    return entry;
  }

  it("parses one large file at a time and keeps small files in parallel", async () => {
    const tasks = mixedTasks();
    const inline = await parseInline(tasks);
    const log = path.join(root, "parse-log.txt");
    process.env.OPENEZ_PARSE_WORKERS = "3";

    const results = await parseTaskBatch(tasks, undefined, {
      workerThreshold: 1,
      workerEntry: loggingWorkerEntry(log),
      serialParseBytes: 2000,
    });

    expect([...results.entries()]).toEqual([...inline.entries()]);
    const events = fs.readFileSync(log, "utf8").trim().split("\n");
    let largeOpen = 0;
    let maxLargeOpen = 0;
    let smallDuringLarge = 0;
    for (const event of events) {
      const [kind, file] = event.split(" ");
      const large = file!.includes("large");
      if (kind === "start" && large) maxLargeOpen = Math.max(maxLargeOpen, ++largeOpen);
      if (kind === "end" && large) largeOpen--;
      if (kind === "start" && !large && largeOpen > 0) smallDuringLarge++;
    }
    expect(events.filter((event) => event.startsWith("start src/large"))).toHaveLength(3);
    expect(maxLargeOpen).toBe(1);
    expect(smallDuringLarge).toBeGreaterThan(0);
  });

  it("parses large files in parallel when the limit is above them", async () => {
    const tasks = mixedTasks();
    const log = path.join(root, "parse-log.txt");
    process.env.OPENEZ_PARSE_WORKERS = "3";

    await parseTaskBatch(tasks, undefined, {
      workerThreshold: 1,
      workerEntry: loggingWorkerEntry(log),
      serialParseBytes: 1_000_000,
    });

    const events = fs.readFileSync(log, "utf8").trim().split("\n");
    // Largest first: the three large files start before any of them ends.
    expect(events.slice(0, 3).every((event) => event.startsWith("start src/large"))).toBe(true);
  });

  it("still finishes when a worker crashes while parsing a large file", async () => {
    const tasks = mixedTasks();
    const inline = await parseInline(tasks);
    const entry = path.join(root, "crashing-worker.ts");
    const indexer = pathToFileURL(
      path.resolve(import.meta.dir, "../packages/indexer/src/index-workspace.ts"),
    ).href;
    fs.writeFileSync(
      entry,
      `import { parentPort } from "node:worker_threads";
import { chunkAndBound } from ${JSON.stringify(indexer)};
parentPort!.on("message", async (task: any) => {
  if (task.relativePath === "src/large0.ts") process.exit(1);
  parentPort!.postMessage({ id: task.id, ok: true, result: await chunkAndBound(task) });
});
`,
    );
    process.env.OPENEZ_PARSE_WORKERS = "3";

    const results = await parseTaskBatch(tasks, undefined, {
      workerThreshold: 1,
      workerEntry: entry,
      serialParseBytes: 2000,
    });

    expect([...results.entries()]).toEqual([...inline.entries()]);
  });
});
