/**
 * Decorators on TS/JS classes and members (Angular `@Component`,
 * `@Injectable`, `@HostListener`, Lit `@customElement`) are kept on their
 * symbols: in the symbol's line range, on its graph node, and findable with
 * `code_query "@Injectable"`.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "bun:test";

import { codeQuery } from "../packages/core/src/retrieval";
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

const FILES: Record<string, string> = {
  "src/cart.service.ts": [
    'import { Injectable } from "@angular/core";',
    "",
    '@Injectable({ providedIn: "root" })',
    "export class CartService {",
    "  add(id: string): void {}",
    "}",
    "",
  ].join("\n"),
  "src/cart.component.ts": [
    'import { Component, HostListener } from "@angular/core";',
    "",
    "@Component({",
    '  selector: "app-cart",',
    '  template: "<p>cart</p>",',
    "})",
    "export class CartComponent {",
    '  @HostListener("window:resize")',
    "  onResize(): void {}",
    "",
    "  plain(): void {}",
    "}",
    "",
  ].join("\n"),
  // Says "Injectable" more often than the service, but carries no decorator.
  "src/notes.ts": [
    "// Injectable services: Injectable means provided by the injector.",
    'export const injectableNotes = "Injectable Injectable Injectable";',
    "",
  ].join("\n"),
  "src/my-card.ts": [
    'import { LitElement } from "lit";',
    'import { customElement } from "lit/decorators.js";',
    "",
    '@customElement("my-card")',
    "export class MyCard extends LitElement {}",
    "",
  ].join("\n"),
};

describe("decorators on symbols", () => {
  it("are recorded, and the symbol's lines start at its first decorator", async () => {
    const parsed = await parseDocument({
      relativePath: "src/cart.component.ts",
      absolutePath: "/src/cart.component.ts",
      content: FILES["src/cart.component.ts"]!,
      targetTokens: 400,
      overlapTokens: 0,
    });
    expect(
      parsed.definedSymbols.map(({ name, startLine, endLine, decorators }) => ({
        name,
        startLine,
        endLine,
        decorators,
      })),
    ).toEqual([
      { name: "CartComponent", startLine: 3, endLine: 12, decorators: ["Component"] },
      {
        name: "CartComponent.onResize",
        startLine: 8,
        endLine: 9,
        decorators: ["HostListener"],
      },
      { name: "CartComponent.plain", startLine: 11, endLine: 11, decorators: undefined },
    ]);
  });

  describe("in a workspace", () => {
    let registryRoot: string;
    let workspaceRoot: string;

    beforeEach(() => {
      registryRoot = fs.mkdtempSync(path.join(os.tmpdir(), "openez-deco-reg-"));
      workspaceRoot = fs.mkdtempSync(path.join(os.tmpdir(), "openez-deco-ws-"));
      process.env.AI_MEMORY_REGISTRY_DB_PATH = path.join(registryRoot, "registry.sqlite");
      process.env.EMBEDDING_PROVIDER = "none";
      closeRegistryDb();
      closeAllWorkspaceDbs();
      for (const [file, content] of Object.entries(FILES)) {
        fs.mkdirSync(path.dirname(path.join(workspaceRoot, file)), { recursive: true });
        fs.writeFileSync(path.join(workspaceRoot, file), content);
      }
    });

    afterEach(() => {
      closeAllWorkspaceDbs();
      closeRegistryDb();
      rmTempDir(registryRoot);
      rmTempDir(workspaceRoot);
      delete process.env.AI_MEMORY_REGISTRY_DB_PATH;
      delete process.env.EMBEDDING_PROVIDER;
    });

    it("are on graph nodes and found by an @-query", async () => {
      const workspace = await createRegistryRepository().ensureWorkspace({
        rootPath: workspaceRoot,
      });
      await indexWorkspace({ workspaceId: workspace.id });
      await ensureGraphReady(workspace.id);

      const rows = await createWorkspaceRepository(workspaceRoot).queryRaw(
        "SELECT label, metadata FROM graph_nodes WHERE type = 'symbol' ORDER BY label",
      );
      const decorated = Object.fromEntries(
        rows.map((row) => [row.label, JSON.parse(row.metadata as string).decorators ?? null]),
      );
      expect(decorated).toEqual({
        CartComponent: ["Component"],
        "CartComponent.onResize": ["HostListener"],
        "CartComponent.plain": null,
        CartService: ["Injectable"],
        "CartService.add": null,
        MyCard: ["customElement"],
      });

      const search = async (query: string) =>
        (
          await codeQuery({
            workspaceId: workspace.id,
            query,
            recordMetrics: false,
            ensureGraph: ensureGraphReady,
          })
        ).sources ?? [];
      const injectable = await search("@Injectable");
      expect(injectable[0]).toMatchObject({ path: "src/cart.service.ts", startLine: 3 });
      const element = await search("which classes use @customElement");
      expect(element.map((source) => source.path)).toContain("src/my-card.ts");
    });
  });
});
