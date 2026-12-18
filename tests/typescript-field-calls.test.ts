import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, test } from "bun:test";

import {
  closeAllWorkspaceDbs,
  closeRegistryDb,
  createRegistryRepository,
  createWorkspaceRepository,
} from "../packages/db/src/sqlite";
import { ensureGraphReady } from "../packages/indexer/src/graph-service";
import { indexWorkspace } from "../packages/indexer/src/index-workspace";
import { rmTempDir } from "./helpers/temp-cleanup";

/**
 * TypeScript/JavaScript calls through a field, parameter or local whose class
 * the source declares (`this.store.save()` with `store = new Store()`) link to
 * that class's method even when another class has a method of the same name.
 */

const cleanups: Array<() => void> = [];

afterEach(() => {
  closeAllWorkspaceDbs();
  closeRegistryDb();
  for (const cleanup of cleanups.splice(0)) cleanup();
  delete process.env.AI_MEMORY_REGISTRY_DB_PATH;
  delete process.env.EMBEDDING_PROVIDER;
});

/** Index the files and return `file#caller -> file#callee` call edges. */
async function callEdges(files: Record<string, string>): Promise<string[]> {
  const registryRoot = fs.mkdtempSync(path.join(os.tmpdir(), "openez-tsfield-reg-"));
  const workspaceRoot = fs.mkdtempSync(path.join(os.tmpdir(), "openez-tsfield-ws-"));
  cleanups.push(() => {
    rmTempDir(registryRoot);
    rmTempDir(workspaceRoot);
  });
  process.env.AI_MEMORY_REGISTRY_DB_PATH = path.join(registryRoot, "registry.sqlite");
  process.env.EMBEDDING_PROVIDER = "none";
  closeRegistryDb();
  closeAllWorkspaceDbs();
  for (const [file, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(workspaceRoot, file)), { recursive: true });
    fs.writeFileSync(path.join(workspaceRoot, file), content);
  }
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
  return rows
    .map((row) => {
      const fromFile = JSON.parse(row.fromMeta as string).filePath as string;
      const toFile = JSON.parse(row.toMeta as string).filePath as string;
      return `${fromFile}#${row.fromLabel} -> ${toFile}#${row.toLabel}`;
    })
    .sort();
}

/** Only the edges into a `save` method. */
async function saveEdges(files: Record<string, string>): Promise<string[]> {
  return (await callEdges(files)).filter((edge) => /\.save$/.test(edge));
}

const TS_CLASSES = {
  "src/store.ts": "export class Store {\n  save(): void {}\n  flush(): void {}\n}\n",
  "src/cache.ts": "export class Cache {\n  save(): void {}\n}\n",
};
const JS_CLASSES = {
  "src/store.js": "export class Store {\n  save() {}\n}\n",
  "src/cache.js": "export class Cache {\n  save() {}\n}\n",
};
const STORE_SAVE = "src/store.ts#Store.save";
const CACHE_SAVE = "src/cache.ts#Cache.save";

describe("typescript field and local calls with a known receiver type", () => {
  test("field built with new and constructor parameter property pick their own class", async () => {
    const edges = await saveEdges({
      ...TS_CLASSES,
      "src/service.ts":
        "import { Store } from './store';\nimport { Cache } from './cache';\nexport class Service {\n  private store = new Store();\n  constructor(private cache: Cache) {}\n  run(): void {\n    this.store.save();\n    this.cache.save();\n  }\n}\n",
    });
    expect(edges).toEqual([
      `src/service.ts#Service.run -> ${CACHE_SAVE}`,
      `src/service.ts#Service.run -> ${STORE_SAVE}`,
    ]);
  });

  test("annotated fields, optional chains, nullable unions and import type bindings", async () => {
    const edges = await saveEdges({
      ...TS_CLASSES,
      "src/service.ts":
        "import type { Store } from './store';\nimport { Cache } from './cache';\nexport class Service {\n  private store: Store;\n  cache?: Cache | null;\n  constructor(store: Store) {\n    this.store = store;\n  }\n  run(): void {\n    this.store.save();\n  }\n  optional(): void {\n    this.cache?.save();\n  }\n  asserted(): void {\n    this.cache!.save();\n  }\n  computed(s: Store): void {\n    const save = 'flush';\n    s[save]();\n  }\n  wrapped(): void {\n    (this.store).save();\n  }\n  satisfied(): void {\n    (this.store satisfies Store).save();\n  }\n  cast(): void {\n    (this.store as unknown as Other).save();\n  }\n}\ninterface Other {\n  save(): void;\n}\n",
    });
    // `s[save]()` calls `flush`, so it is not an edge to `save`; an `as` cast
    // changes the type, so it links nothing.
    expect(edges).toEqual([
      `src/service.ts#Service.asserted -> ${CACHE_SAVE}`,
      `src/service.ts#Service.optional -> ${CACHE_SAVE}`,
      `src/service.ts#Service.run -> ${STORE_SAVE}`,
      `src/service.ts#Service.satisfied -> ${STORE_SAVE}`,
      `src/service.ts#Service.wrapped -> ${STORE_SAVE}`,
    ]);
  });

  test("locals and typed parameters pick their own class", async () => {
    const edges = await saveEdges({
      ...TS_CLASSES,
      "src/service.ts":
        "import { Store } from './store';\nimport { Cache } from './cache';\nexport function viaConst(): void {\n  const s = new Store();\n  s.save();\n}\nexport function viaLet(): void {\n  let c = new Cache();\n  c.save();\n}\nexport function viaAnnotation(): void {\n  let s: Store | undefined;\n  s!.flush();\n  const c: Cache = make();\n  c.save();\n}\nexport function viaParam(store: Store, cache: Cache = new Cache()): void {\n  store.save();\n  cache.save();\n}\nexport const viaArrow = (cache: Cache) => {\n  cache.save();\n};\ndeclare function make(): any;\n",
    });
    expect(edges).toEqual([
      `src/service.ts#viaAnnotation -> ${CACHE_SAVE}`,
      `src/service.ts#viaArrow -> ${CACHE_SAVE}`,
      `src/service.ts#viaConst -> ${STORE_SAVE}`,
      `src/service.ts#viaLet -> ${CACHE_SAVE}`,
      `src/service.ts#viaParam -> ${CACHE_SAVE}`,
      `src/service.ts#viaParam -> ${STORE_SAVE}`,
    ]);
  });

  test("the innermost binding decides the type", async () => {
    const edges = await saveEdges({
      ...TS_CLASSES,
      "src/service.ts":
        "import { Store } from './store';\nimport { Cache } from './cache';\nexport function run(s: Store): void {\n  {\n    const s = new Cache();\n    s.save();\n  }\n  s.save();\n  const later = () => {\n    const s = make();\n    s.save();\n  };\n  later();\n}\ndeclare function make(): any;\n",
    });
    expect(edges).toEqual([
      `src/service.ts#run -> ${CACHE_SAVE}`,
      `src/service.ts#run -> ${STORE_SAVE}`,
    ]);
  });

  test("a class declared in the same file", async () => {
    const edges = await callEdges({
      "src/cache.ts": "export class Cache {\n  save(): void {}\n}\n",
      "src/app.ts":
        "class Store {\n  save(): void {}\n}\nexport class Service {\n  private readonly store = new Store();\n  run(): void {\n    this.store.save();\n  }\n}\n",
    });
    expect(edges).toEqual([
      "src/app.ts#Service -> src/app.ts#Store",
      "src/app.ts#Service.run -> src/app.ts#Store.save",
    ]);
  });

  test("no edge when the receiver's type is not certain", async () => {
    const edges = await saveEdges({
      ...TS_CLASSES,
      "src/service.ts": [
        "import { Store } from './store';",
        "import { Cache } from './cache';",
        "declare function make(): any;",
        "export class FromCall {",
        "  private store = make();",
        "  run(): void { this.store.save(); }",
        "}",
        "export class Reassigned {",
        "  private store = new Store();",
        "  reset(): void { this.store = new Cache() as any; }",
        "  run(): void { this.store.save(); }",
        "}",
        "export class Generic<Store> {",
        "  item!: Store;",
        "  run(): void { this.item.save(); }",
        "}",
        "export class OtherThis {",
        "  private store = new Store();",
        "  run(): void {",
        "    const f = function (this: any) { this.store.save(); };",
        "    f();",
        "  }",
        "  static stat(this: any): void { this.store.save(); }",
        "}",
        "export function unknownLocal(): void {",
        "  var s = new Store();",
        "  s.save();",
        "}",
        "",
      ].join("\n"),
    });
    expect(edges).toEqual([]);
  });

  test("a receiver typed as an outside class keeps the unique-name rule", async () => {
    const edges = await callEdges({
      "src/store.ts": "export class Store {\n  persistAll(): void {}\n}\n",
      "src/service.ts":
        "import { Client } from 'external-lib';\nexport class Service {\n  private client = new Client();\n  run(): void {\n    this.client.persistAll();\n  }\n}\n",
    });
    expect(edges).toEqual(["src/service.ts#Service.run -> src/store.ts#Store.persistAll"]);
  });
});

describe("javascript field and local calls with a known receiver type", () => {
  test("fields assigned new in the constructor pick their own class", async () => {
    const edges = await saveEdges({
      ...JS_CLASSES,
      "src/service.js":
        "import { Store } from './store.js';\nimport { Cache } from './cache.js';\nexport class Service {\n  constructor() {\n    this.store = new Store();\n    this.cache = new Cache();\n  }\n  run() {\n    this.store.save();\n    this.cache.save();\n  }\n}\n",
    });
    expect(edges).toEqual([
      "src/service.js#Service.run -> src/cache.js#Cache.save",
      "src/service.js#Service.run -> src/store.js#Store.save",
    ]);
  });

  test("a const local links; a let local or a field given another value does not", async () => {
    const edges = await saveEdges({
      ...JS_CLASSES,
      "src/service.js": [
        "import { Store } from './store.js';",
        "import { Cache } from './cache.js';",
        "export function viaConst() {",
        "  const c = new Cache();",
        "  c.save();",
        "}",
        "export function viaLet() {",
        "  let s = new Store();",
        "  s.save();",
        "}",
        "export class Mixed {",
        "  constructor(store) {",
        "    this.store = new Store();",
        "    if (store) this.store = store;",
        "  }",
        "  run() { this.store.save(); }",
        "}",
        "",
      ].join("\n"),
    });
    expect(edges).toEqual(["src/service.js#viaConst -> src/cache.js#Cache.save"]);
  });
});
