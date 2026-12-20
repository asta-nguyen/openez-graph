/**
 * Components used in markup link like calls: JSX tags (`<Header />`,
 * `<Layout.Logo />`) in TSX/JSX, and in Vue, Svelte and Astro templates the
 * component tags (`<Child />`, `<child-item>`), event handlers
 * (`@ping="onPing"`, `on:click={open}`) and calls in expressions
 * (`{{ shout(item) }}`, `{format(title)}`). Markup references leave from the
 * component itself, which the default import of its file names.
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

const FIXTURE_DIR = path.join(import.meta.dir, "fixtures", "component-templates");

describe("JSX component references", () => {
  it("records component tags, not HTML elements", async () => {
    const content = [
      'import * as UI from "./ui";',
      "export function Page() {",
      "  return (",
      "    <main>",
      "      <UI.Card.Title />",
      "      <Button onClick={() => go()} />",
      "      <svg:rect />",
      "    </main>",
      "  );",
      "}",
    ].join("\n");
    const parsed = await parseDocument({
      relativePath: "Page.tsx",
      absolutePath: "/Page.tsx",
      content,
      targetTokens: 400,
      overlapTokens: 0,
    });
    expect(parsed.callExpressions.map((call) => call.calleeName).sort()).toEqual([
      "Button",
      "UI.Card.Title",
      "go",
    ]);
  });
});

describe("component references in the graph", () => {
  let registryRoot: string;
  let workspaceRoot: string;

  beforeEach(() => {
    registryRoot = fs.mkdtempSync(path.join(os.tmpdir(), "openez-tplref-reg-"));
    workspaceRoot = fs.mkdtempSync(path.join(os.tmpdir(), "openez-tplref-ws-"));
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

  it("link JSX tags and template usage exactly", async () => {
    const workspace = await createRegistryRepository().ensureWorkspace({ rootPath: workspaceRoot });
    await indexWorkspace({ workspaceId: workspace.id });
    await ensureGraphReady(workspace.id);
    const rows = await createWorkspaceRepository(workspaceRoot).queryRaw(
      `SELECT sf.label AS fromLabel, sf.metadata AS fromMeta,
              st.label AS toLabel, st.metadata AS toMeta
         FROM graph_edges e
         JOIN graph_nodes sf ON sf.id = e.from_node_id
         JOIN graph_nodes st ON st.id = e.to_node_id
        WHERE e.type = 'calls' AND sf.type = 'symbol' AND st.type = 'symbol'`,
    );
    const edges = rows
      .map((row) => {
        const fromFile = JSON.parse(row.fromMeta as string).filePath as string;
        const toFile = JSON.parse(row.toMeta as string).filePath as string;
        return `${fromFile}#${row.fromLabel} -> ${toFile}#${row.toLabel}`;
      })
      .sort();
    const c = "src/components";
    expect(edges).toEqual(
      [
        // JSX: a same-file component, a named import, a namespace import and
        // the default import of a Vue component.
        "src/App.tsx#App -> src/App.tsx#Footer",
        "src/App.tsx#App -> src/Header.tsx#Header",
        "src/App.tsx#App -> src/Header.tsx#Logo",
        `src/App.tsx#App -> ${c}/Parent.vue#Parent`,
        // Vue: a handler in a template-only child.
        `${c}/Child.vue#Child -> ${c}/Child.vue#ping`,
        // Vue Options API: the template reaches the component's members.
        `${c}/Legacy.vue#default -> ${c}/Legacy.vue#default.save`,
        `${c}/Legacy.vue#default -> ${c}/Legacy.vue#default.total`,
        // Svelte: a component tag, handlers and an expression call.
        `${c}/Panel.svelte#Panel -> ${c}/Badge.svelte#Badge`,
        `${c}/Panel.svelte#Panel -> ${c}/Panel.svelte#close`,
        `${c}/Panel.svelte#Panel -> ${c}/Panel.svelte#open`,
        `${c}/Panel.svelte#Panel -> src/utils.ts#format`,
        // Vue: PascalCase and kebab-case tags, a handler, expression calls.
        // `<Transition>` and `title.toUpperCase()` name nothing in the script.
        `${c}/Parent.vue#Parent -> ${c}/Child.vue#Child`,
        `${c}/Parent.vue#Parent -> ${c}/ChildItem.vue#ChildItem`,
        `${c}/Parent.vue#Parent -> ${c}/Parent.vue#onPing`,
        `${c}/Parent.vue#Parent -> ${c}/Parent.vue#shout`,
        `${c}/Parent.vue#Parent -> src/utils.ts#format`,
      ].sort(),
    );
  });
});
