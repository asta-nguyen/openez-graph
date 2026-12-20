/**
 * Angular components: `templateUrl` and style files are file dependencies,
 * calls in an inline or `templateUrl` template (`(click)="addItem()"`,
 * `{{ total() }}`, `@if (isEmpty())`) link the component to its methods, and
 * a custom element tag (`<app-cart>`) links to the component whose selector
 * it matches.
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
import {
  angularTemplateReferences,
  elementSelectors,
} from "../packages/indexer/src/parsers/angular-template";
import { rmTempDir } from "./helpers/temp-cleanup";

const FIXTURE_DIR = path.join(import.meta.dir, "fixtures", "angular-templates");

describe("Angular template references", () => {
  it("finds bare member calls and custom element tags", () => {
    const template = [
      '<!-- <app-ghost (click)="ghost()"> -->',
      '<button (click)="save(item); log()" [disabled]="!canSave()">Save</button>',
      '<li *ngFor="let item of items(); trackBy: trackById">{{ item.label() }}</li>',
      '@for (row of rows(); track row.id) { <app-row [row]="row" /> }',
      "{{ total() | currency }}",
    ].join("\n");
    const references = angularTemplateReferences(template);
    expect(
      references
        .filter((r) => r.kind === "call")
        .map((r) => r.name)
        .sort(),
    ).toEqual(["canSave", "items", "log", "rows", "save", "total"]);
    expect(references.filter((r) => r.kind === "tag").map((r) => r.name)).toEqual(["app-row"]);
    const save = references.find((r) => r.name === "save")!;
    expect(template.slice(save.start, save.start + 4)).toBe("save");
  });

  it("names calls on a field by their path, not on template variables", () => {
    const template = [
      "<p>{{ cart.total() }} {{ cart?.count() }} {{ user!.name() }}</p>",
      '<li *ngFor="let row of rows()">{{ row.label() }}</li>',
      "@for (item of items(); track item.id) { {{ item.price() }} }",
      '<input #search (keyup)="search.focus(); find(search.value)" />',
      "{{ load().then(done) }}",
    ].join("\n");
    expect(
      angularTemplateReferences(template)
        .filter((reference) => reference.kind === "call")
        .map((reference) => reference.name)
        .sort(),
    ).toEqual(["cart.count", "cart.total", "find", "items", "load", "rows", "user.name"]);
  });

  it("matches element selectors only", () => {
    expect(elementSelectors("app-badge, [appBadge], button.primary, x-y")).toEqual([
      "app-badge",
      "x-y",
    ]);
  });
});

describe("Angular components in the graph", () => {
  let registryRoot: string;
  let workspaceRoot: string;

  beforeEach(() => {
    registryRoot = fs.mkdtempSync(path.join(os.tmpdir(), "openez-ng-reg-"));
    workspaceRoot = fs.mkdtempSync(path.join(os.tmpdir(), "openez-ng-ws-"));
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

  async function indexAndRead(): Promise<{ calls: string[]; imports: string[] }> {
    const workspace = await createRegistryRepository().ensureWorkspace({ rootPath: workspaceRoot });
    await indexWorkspace({ workspaceId: workspace.id });
    await ensureGraphReady(workspace.id);
    const rows = await createWorkspaceRepository(workspaceRoot).queryRaw(
      `SELECT e.type AS type, sf.type AS fromType, sf.label AS fromLabel, sf.metadata AS fromMeta,
              st.label AS toLabel, st.metadata AS toMeta
         FROM graph_edges e
         JOIN graph_nodes sf ON sf.id = e.from_node_id
         JOIN graph_nodes st ON st.id = e.to_node_id
        WHERE e.type IN ('calls', 'imports')`,
    );
    const calls: string[] = [];
    const imports: string[] = [];
    for (const row of rows) {
      if (row.type === "imports") {
        imports.push(`${row.fromLabel} -> ${row.toLabel}`);
      } else if (row.fromType === "symbol") {
        const fromFile = JSON.parse(row.fromMeta as string).filePath as string;
        const toFile = JSON.parse(row.toMeta as string).filePath as string;
        calls.push(`${fromFile}#${row.fromLabel} -> ${toFile}#${row.toLabel}`);
      } else {
        calls.push(`${row.fromLabel} -> ${row.toLabel}`);
      }
    }
    return { calls: calls.sort(), imports: imports.sort() };
  }

  it("link templates, their member calls and selector tags", async () => {
    const { calls, imports } = await indexAndRead();
    const app = "src/app/app.component.ts";
    const cart = "src/app/cart.component.ts";
    expect(calls).toEqual(
      [
        // Inline template: a selector tag, two member calls and
        // `cart?.clear()` on a constructor-injected field.
        `${app}#AppComponent -> ${cart}#CartComponent`,
        `${app}#AppComponent -> src/app/cart.service.ts#CartService.clear`,
        `${app}#AppComponent -> ${app}#AppComponent.reset`,
        `${app}#AppComponent -> ${app}#AppComponent.title`,
        // templateUrl file: member calls, a selector tag, and `cart.total()`
        // on the `inject(CartService)` field, all from the owner.
        `${cart}#CartComponent -> src/app/badge.component.ts#BadgeComponent`,
        `${cart}#CartComponent -> src/app/cart.service.ts#CartService.total`,
        `${cart}#CartComponent -> ${cart}#CartComponent.addItem`,
        `${cart}#CartComponent -> ${cart}#CartComponent.count`,
        `${cart}#CartComponent -> ${cart}#CartComponent.isEmpty`,
        // ListComponent: `cart` in `let cart of carts` is the loop variable,
        // not the field, so its `cart.total()` links nothing.
        // Plain TypeScript, through constructor injection and inject().
        `${cart}#CartComponent.addItem -> src/app/cart.service.ts#CartService.add`,
        `${cart}#CartComponent.addItem -> src/app/cart.service.ts#CartService.total`,
      ].sort(),
    );
    expect(imports).toEqual(
      [
        `${app} -> src/app/app.component.css`,
        `${app} -> src/app/cart.service.ts`,
        "src/app/list.component.ts -> src/app/cart.service.ts",
        `${cart} -> src/app/cart.component.html`,
        `${cart} -> src/app/cart.service.ts`,
      ].sort(),
    );
  });

  it("link nothing from a template two components share", async () => {
    const other = [
      'import { Component } from "@angular/core";',
      '@Component({ selector: "app-other", templateUrl: "./cart.component.html" })',
      "export class OtherComponent {",
      "  addItem(): void {}",
      "}",
      "",
    ].join("\n");
    fs.writeFileSync(path.join(workspaceRoot, "src/app/other.component.ts"), other);
    const { calls } = await indexAndRead();
    expect(
      calls.filter((edge) => edge.startsWith("src/app/cart.component.ts#CartComponent ->")),
    ).toEqual([]);
  });
});
