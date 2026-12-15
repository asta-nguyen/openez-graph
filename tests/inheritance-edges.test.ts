import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { symbolCard } from "../packages/core/src/graph";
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
  registryRoot = fs.mkdtempSync(path.join(os.tmpdir(), "openez-inherit-registry-"));
  workspaceRoot = fs.mkdtempSync(path.join(os.tmpdir(), "openez-inherit-workspace-"));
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

describe("inheritance edges and constructor calls", () => {
  it("links extends and implements across files, type-only imports included", async () => {
    write(
      "shapes/base.ts",
      "export interface Shape {\n  area(): number;\n}\nexport class Base {}\n",
    );
    write(
      "shapes/square.ts",
      'import type { Shape } from "./base";\nimport { Base } from "./base";\nexport class Square extends Base implements Shape {\n  area() {\n    return 1;\n  }\n}\n',
    );
    write(
      "shapes/named.ts",
      'import * as base from "./base";\nexport interface Named extends base.Shape {\n  name: string;\n}\nclass Local extends Error {}\n',
    );

    const square = await card("Square");
    expect(square?.supertypes.map((entry) => `${entry.relation} ${entry.label}`)).toEqual([
      "extends Base",
      "implements Shape",
    ]);
    expect(square?.text).toContain("Extends: Base (shapes/base.ts:4)");
    expect(square?.text).toContain("Implements: Shape (shapes/base.ts:1)");

    const shape = await card("shapes/base.ts#Shape");
    expect(shape?.subtypes.map((entry) => `${entry.label} ${entry.relation}`).sort()).toEqual([
      "Named extends",
      "Square implements",
    ]);
    expect(shape?.text).toContain("- shapes/square.ts:3 Square (implements)");

    // An external base (Error) makes no edge.
    expect((await card("Local"))?.supertypes).toEqual([]);
  });

  it("lists `new Foo()` as a caller of the class", async () => {
    write("trail.ts", "export class Trail {\n  constructor(readonly size: number) {}\n}\n");
    write(
      "app.ts",
      'import { Trail } from "./trail";\nexport function start() {\n  return new Trail(2);\n}\nconst local = new Map();\n',
    );
    const trail = await card("Trail");
    expect(
      trail?.callers.map((caller) => `${caller.path}:${caller.callLine} ${caller.label}`),
    ).toEqual(["app.ts:3 start"]);
  });

  it("links Python base classes, imported ones included", async () => {
    write("pkg/__init__.py", "");
    write("pkg/base.py", "class SecurityBase:\n    scheme_name: str\n");
    write(
      "pkg/oauth.py",
      'from typing import Generic, TypeVar\nfrom pkg.base import SecurityBase\n\nT = TypeVar("T")\n\nclass OAuth(SecurityBase, Generic[T], metaclass=type):\n    pass\n\nclass Bearer(\n    OAuth,\n):\n    pass\n',
    );
    const base = await card("SecurityBase");
    expect(base?.subtypes.map((entry) => `${entry.path} ${entry.label}`)).toEqual([
      "pkg/oauth.py OAuth",
    ]);
    const oauth = await card("OAuth");
    expect(oauth?.supertypes.map((entry) => entry.label)).toEqual(["SecurityBase"]);
    expect(oauth?.subtypes.map((entry) => entry.label)).toEqual(["Bearer"]);
  });
});
