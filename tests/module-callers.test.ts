import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { MODULE_CALLER_LABEL, symbolCard } from "../packages/core/src/graph";
import { createSourceReader } from "../packages/core/src/source-lines";
import {
  closeAllWorkspaceDbs,
  closeRegistryDb,
  createRegistryRepository,
} from "../packages/db/src/sqlite";
import { ensureGraphReady } from "../packages/indexer/src/graph-service";
import { indexWorkspace } from "../packages/indexer/src/index-workspace";

let registryRoot: string;
let workspaceRoot: string;
let workspaceId: string;

beforeEach(() => {
  registryRoot = fs.mkdtempSync(path.join(os.tmpdir(), "openez-module-registry-"));
  workspaceRoot = fs.mkdtempSync(path.join(os.tmpdir(), "openez-module-workspace-"));
  process.env.AI_MEMORY_REGISTRY_DB_PATH = path.join(registryRoot, "registry.sqlite");
  process.env.EMBEDDING_PROVIDER = "none";
  closeRegistryDb();
  closeAllWorkspaceDbs();
});

afterEach(() => {
  closeAllWorkspaceDbs();
  closeRegistryDb();
  fs.rmSync(registryRoot, { recursive: true, force: true });
  fs.rmSync(workspaceRoot, { recursive: true, force: true });
  delete process.env.AI_MEMORY_REGISTRY_DB_PATH;
  delete process.env.EMBEDDING_PROVIDER;
});

function write(file: string, content: string) {
  fs.mkdirSync(path.dirname(path.join(workspaceRoot, file)), { recursive: true });
  fs.writeFileSync(path.join(workspaceRoot, file), content);
}

async function card(reference: string) {
  const workspace = await createRegistryRepository().ensureWorkspace({ rootPath: workspaceRoot });
  workspaceId = workspace.id;
  await indexWorkspace({ workspaceId });
  await ensureGraphReady(workspaceId);
  return symbolCard({
    workspaceId,
    reference,
    maxTokens: 2000,
    readLines: createSourceReader(workspaceRoot),
  });
}

describe("callers outside named functions", () => {
  it("lists top-level code and test callbacks with every call line", async () => {
    write("money.ts", "export function roundCents(n: number) {\n  return Math.round(n);\n}\n");
    write(
      "money.test.ts",
      'import { roundCents } from "./money";\n' +
        "declare const it: (name: string, run: () => void) => void;\n" +
        'it("rounds down", () => {\n' +
        "  roundCents(1.2);\n" +
        "});\n" +
        'it("rounds up", () => {\n' +
        "  [1.7].map((n) => roundCents(n));\n" +
        "});\n",
    );
    write(
      "actions.ts",
      'import { roundCents } from "./money";\n' +
        "declare const register: (action: object) => object;\n" +
        "export const actionRound = register({\n" +
        "  perform: (n: number) => roundCents(n),\n" +
        "});\n",
    );

    const result = await card("roundCents");
    expect(result?.totalCallers).toBe(2);
    const testCaller = result?.callers.find((caller) => caller.path === "money.test.ts");
    expect(testCaller?.scope).toBe("module");
    expect(testCaller?.label).toBe(MODULE_CALLER_LABEL);
    expect(testCaller?.callLines).toEqual([4, 7]);
    expect(result?.text).toContain(`- money.test.ts:4,7 ${MODULE_CALLER_LABEL}`);
    expect(result?.text).toContain(`- actions.ts:4 ${MODULE_CALLER_LABEL}`);
  });

  it("puts calls in a class field on the class", async () => {
    write("log.ts", "export function logEvent(name: string) {\n  return name;\n}\n");
    write(
      "panel.ts",
      'import { logEvent } from "./log";\n' +
        "export class Panel {\n" +
        '  opened = logEvent("open");\n' +
        "}\n",
    );

    const result = await card("logEvent");
    expect(result?.callers.map((caller) => [caller.label, caller.callLine])).toEqual([
      ["Panel", 3],
    ]);
  });

  it("shows a recursive function's self-call line, not its declaration", async () => {
    write(
      "walk.py",
      "def walk_tree(node):\n" +
        "    if node is None:\n" +
        "        return 0\n" +
        "    return 1 + walk_tree(node.next)\n",
    );

    const result = await card("walk_tree");
    expect(result?.callers.map((caller) => [caller.label, caller.callLine])).toEqual([
      ["walk_tree", 4],
    ]);
  });
});

describe("instance method calls", () => {
  it("links a call on a variable to the one class method with that name", async () => {
    write(
      "scene.ts",
      "export class Scene {\n" +
        "  replaceAllElements(items: number[]) {\n" +
        "    return items;\n" +
        "  }\n" +
        "}\n",
    );
    write(
      "use.ts",
      'import type { Scene } from "./scene";\n' +
        "export function reset(scene: Scene) {\n" +
        "  scene.replaceAllElements([]);\n" +
        "}\n" +
        "export function draw(ctx: { translate(x: number): void }) {\n" +
        "  ctx.translate(1);\n" +
        "}\n",
    );
    write(
      "viewport.ts",
      "export class Viewport {\n  translate(x: number) {\n    return x;\n  }\n}\n",
    );

    const scene = await card("Scene.replaceAllElements");
    expect(scene?.callers.map((caller) => caller.label)).toEqual(["reset"]);
    const viewport = await card("Viewport.translate");
    expect(viewport?.totalCallers).toBe(0);
  });

  it("does not link built-in method names or calls on another package's object", async () => {
    write("list.ts", "export class List {\n  push(item: number) {\n    return item;\n  }\n}\n");
    write(
      "ui.ts",
      'import { fireEvent } from "@testing-library/react";\n' +
        "export class Mouse {\n" +
        "  press() {\n" +
        "    return 1;\n" +
        "  }\n" +
        "}\n" +
        "export function run(items: number[], button: Element) {\n" +
        "  items.push(1);\n" +
        "  fireEvent.press(button);\n" +
        "}\n",
    );

    expect((await card("List.push"))?.totalCallers).toBe(0);
    expect((await card("Mouse.press"))?.totalCallers).toBe(0);
  });
});
