import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import chokidar from "../apps/cli/node_modules/chokidar";

import { createWatchIgnore } from "../packages/indexer/src/scanner";

let root: string;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "openez-watch-"));
  fs.mkdirSync(path.join(root, "src"));
  fs.mkdirSync(path.join(root, ".openez"));
  fs.mkdirSync(path.join(root, "node_modules", "pkg"), { recursive: true });
  fs.writeFileSync(path.join(root, "src", "a.ts"), "export const a = 1;\n");
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

const settle = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("createWatchIgnore", () => {
  it("ignores the directories and their contents relative to the root only", () => {
    const ignore = createWatchIgnore(root);
    expect(ignore(path.join(root, ".openez"))).toBe(true);
    expect(ignore(path.join(root, ".openez", "index.sqlite"))).toBe(true);
    expect(ignore(path.join(root, "packages", "x", "dist", "out.js"))).toBe(true);
    expect(ignore(path.join(root, "crate", "target", "debug", "app"))).toBe(true);
    expect(ignore(path.join(root, "src", "a.ts"))).toBe(false);
    expect(ignore(path.join(root, "src", "distance.ts"))).toBe(false);

    const nestedRoot = path.join(root, "build", "app");
    expect(createWatchIgnore(nestedRoot)(path.join(nestedRoot, "src", "a.ts"))).toBe(false);
  });

  it("keeps a real chokidar watcher quiet for .openez writes and live for source edits", async () => {
    const events: string[] = [];
    const watcher = chokidar.watch(root, { ignored: createWatchIgnore(root), ignoreInitial: true });
    await new Promise<void>((resolve) => watcher.on("ready", () => resolve()));
    watcher.on("all", (_event, filePath) => events.push(path.relative(root, filePath)));
    try {
      fs.writeFileSync(path.join(root, ".openez", "index.sqlite"), "db");
      fs.writeFileSync(path.join(root, ".openez", "workspace.json"), "{}");
      fs.writeFileSync(path.join(root, "node_modules", "pkg", "index.js"), "x");
      await settle(500);
      expect(events).toEqual([]);

      fs.writeFileSync(path.join(root, "src", "a.ts"), "export const a = 2;\n");
      await settle(500);
      expect(events).toEqual([path.join("src", "a.ts")]);

      fs.writeFileSync(path.join(root, "src", "a.ts"), "export const a = 3;\n");
      await settle(500);
      expect(events).toEqual([path.join("src", "a.ts"), path.join("src", "a.ts")]);
    } finally {
      await watcher.close();
    }
  });
});
