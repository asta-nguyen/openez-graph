/**
 * Vue Options API components (`export default { methods: … }`,
 * `defineComponent({…})`, in `.vue`, `.ts` and `.js` files): methods,
 * computed properties, watchers and function-valued options are method
 * symbols, `this.x()` links to them, and a bare call inside them still
 * resolves to its import.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "bun:test";

import {
  closeAllWorkspaceDbs,
  closeRegistryDb,
  createRegistryRepository,
  createWorkspaceRepository,
} from "../packages/db/src/sqlite";
import { ensureGraphReady } from "../packages/indexer/src/graph-service";
import { indexWorkspace } from "../packages/indexer/src/index-workspace";
import { parseDocument } from "../packages/indexer/src/parsers";
import { rmTempDir } from "./helpers/temp-cleanup";

const FIXTURE_DIR = path.join(import.meta.dir, "fixtures", "vue-options-api");

async function symbolsOf(relativePath: string) {
  const content = fs.readFileSync(path.join(FIXTURE_DIR, relativePath), "utf8");
  const parsed = await parseDocument({
    relativePath,
    absolutePath: path.join(FIXTURE_DIR, relativePath),
    content,
    targetTokens: 400,
    overlapTokens: 0,
  });
  return parsed.definedSymbols.map((symbol) => [
    symbol.name,
    symbol.symbolType,
    symbol.startLine,
    symbol.endLine,
  ]);
}

describe("Vue Options API symbols", () => {
  it("names methods, computed, watchers and hooks after the component", async () => {
    expect(await symbolsOf("src/components/Cart.vue")).toEqual([
      ["default", "variable", 8, 57],
      ["default.data", "method", 10, 12],
      ["default.total", "method", 14, 16],
      ["default.label", "method", 17, 24],
      ["default.watch.items", "method", 27, 29],
      ["default.watch.user.name", "method", 30, 35],
      ["default.mounted", "method", 37, 39],
      ["default.count", "method", 41, 43],
      ["default.describe", "method", 44, 46],
      ["default.persist", "method", 47, 49],
      ["default.save", "method", 50, 52],
      ["default.rename", "method", 53, 55],
    ]);
  });

  it("reads defineComponent in TypeScript and option objects in JavaScript", async () => {
    expect(await symbolsOf("src/widget.ts")).toEqual([
      ["Widget", "variable", 4, 13],
      ["Widget.refresh", "method", 6, 8],
      ["Widget.reload", "method", 9, 11],
    ]);
    expect((await symbolsOf("src/mixin.js")).map(([name]) => name)).toEqual([
      "track",
      "default",
      "default.notify",
    ]);
  });

  it("leaves an object without Vue options alone", async () => {
    expect((await symbolsOf("src/config.ts")).map(([name]) => name)).toEqual(["boot", "default"]);
  });
});

describe("Vue Options API in the graph", () => {
  let registryRoot: string;
  let workspaceRoot: string;

  beforeEach(() => {
    registryRoot = fs.mkdtempSync(path.join(os.tmpdir(), "openez-vueopt-reg-"));
    workspaceRoot = fs.mkdtempSync(path.join(os.tmpdir(), "openez-vueopt-ws-"));
    process.env.AI_MEMORY_REGISTRY_DB_PATH = path.join(registryRoot, "registry.sqlite");
    process.env.EMBEDDING_PROVIDER = "none";
    closeRegistryDb();
    closeAllWorkspaceDbs();
    fs.cpSync(FIXTURE_DIR, workspaceRoot, { recursive: true });
  });

  afterEach(() => {
    closeAllWorkspaceDbs();
    closeRegistryDb();
    rmTempDir(registryRoot);
    rmTempDir(workspaceRoot);
    delete process.env.AI_MEMORY_REGISTRY_DB_PATH;
    delete process.env.EMBEDDING_PROVIDER;
  });

  async function calls(repo: ReturnType<typeof createWorkspaceRepository>): Promise<string[]> {
    const rows = await repo.queryRaw(
      `SELECT sf.label AS fromLabel, sf.metadata AS fromMeta,
              st.label AS toLabel, st.metadata AS toMeta
         FROM graph_edges e
         JOIN graph_nodes sf ON sf.id = e.from_node_id
         JOIN graph_nodes st ON st.id = e.to_node_id
        WHERE e.type = 'calls' AND sf.type = 'symbol' AND st.type = 'symbol'`,
    );
    return rows
      .map((row) => {
        const fromFile = JSON.parse(row.fromMeta as string).filePath as string;
        const toFile = JSON.parse(row.toMeta as string).filePath as string;
        return `${fromFile}#${row.fromLabel} -> ${toFile}#${row.toLabel}`;
      })
      .sort();
  }

  it("links this-calls to members and bare calls to imports", async () => {
    const workspace = await createRegistryRepository().ensureWorkspace({ rootPath: workspaceRoot });
    await indexWorkspace({ workspaceId: workspace.id });
    await ensureGraphReady(workspace.id);
    const cart = "src/components/Cart.vue";
    expect(await calls(createWorkspaceRepository(workspaceRoot))).toEqual(
      [
        `${cart}#default.label -> ${cart}#default.describe`,
        `${cart}#default.mounted -> src/api.ts#fetchItems`,
        // `save(...)` in a method is the import, not the `save` method.
        `${cart}#default.persist -> src/api.ts#save`,
        `${cart}#default.save -> ${cart}#default.persist`,
        `${cart}#default.total -> ${cart}#default.count`,
        `${cart}#default.watch.items -> ${cart}#default.persist`,
        `${cart}#default.watch.user.name -> ${cart}#default.persist`,
        "src/mixin.js#default.notify -> src/mixin.js#track",
        "src/widget.ts#Widget.refresh -> src/widget.ts#Widget.reload",
        "src/widget.ts#Widget.reload -> src/api.ts#fetchItems",
      ].sort(),
    );
  });

  it("re-parses unchanged files with Vue options once after an upgrade", async () => {
    const workspace = await createRegistryRepository().ensureWorkspace({ rootPath: workspaceRoot });
    await indexWorkspace({ workspaceId: workspace.id });
    const repo = createWorkspaceRepository(workspaceRoot);
    // An index from #98's component parser (component-v1).
    repo.setMeta("component_parser_version", "component-v1");
    const upgraded = await indexWorkspace({ workspaceId: workspace.id });
    // Cart.vue, widget.ts and mixin.js; api.ts and config.ts have no Vue options.
    expect(upgraded.filesUpdated).toBe(3);
    expect(repo.getMeta("component_parser_version")).toBe("component-v2");
    expect((await indexWorkspace({ workspaceId: workspace.id })).filesUpdated).toBe(0);
  });
});
