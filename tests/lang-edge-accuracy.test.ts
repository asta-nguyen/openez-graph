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
import { indexWorkspace, resetNativeParserCache } from "../packages/indexer/src/index-workspace";
import { ensureGraphReady } from "../packages/indexer/src/graph-service";
import { rmTempDir } from "./helpers/temp-cleanup";

/**
 * Call and import edges for the languages resolved by unique-resolver.ts. Each fixture
 * under `tests/fixtures/lang-edges/<language>/<case>/` is indexed, its graph built, and the
 * observed `calls` edges between symbols (`file#symbol`) and `imports` edges between files
 * must equal `expected-edges.json` exactly: a missing caller and a wrong caller both fail.
 */

const FIXTURES_DIR = path.join(import.meta.dir, "fixtures", "lang-edges");

interface ExpectedEdge {
  from: string;
  to: string;
}

interface ExpectedFile {
  calls: ExpectedEdge[];
  imports: ExpectedEdge[];
}

const cleanups: Array<() => void> = [];

afterEach(() => {
  closeAllWorkspaceDbs();
  closeRegistryDb();
  for (const cleanup of cleanups.splice(0)) cleanup();
  delete process.env.AI_MEMORY_REGISTRY_DB_PATH;
  delete process.env.EMBEDDING_PROVIDER;
  resetNativeParserCache();
});

const edgeKey = (edge: ExpectedEdge) => `${edge.from} -> ${edge.to}`;

async function indexFixture(
  fixtureDir: string,
): Promise<{ calls: string[]; imports: string[]; symbols: number }> {
  const registryRoot = fs.mkdtempSync(path.join(os.tmpdir(), "openez-langedges-reg-"));
  const workspaceRoot = fs.mkdtempSync(path.join(os.tmpdir(), "openez-langedges-ws-"));
  cleanups.push(() => {
    rmTempDir(registryRoot);
    rmTempDir(workspaceRoot);
  });
  process.env.AI_MEMORY_REGISTRY_DB_PATH = path.join(registryRoot, "registry.sqlite");
  process.env.EMBEDDING_PROVIDER = "none";
  closeRegistryDb();
  closeAllWorkspaceDbs();
  resetNativeParserCache();
  fs.cpSync(fixtureDir, workspaceRoot, { recursive: true });
  fs.rmSync(path.join(workspaceRoot, "expected-edges.json"));

  const workspace = await createRegistryRepository().ensureWorkspace({ rootPath: workspaceRoot });
  await indexWorkspace({ workspaceId: workspace.id });
  await ensureGraphReady(workspace.id);

  const repo = createWorkspaceRepository(workspaceRoot);
  const symbolRows = await repo.queryRaw(
    "SELECT count(*) AS c FROM graph_nodes WHERE type = 'symbol'",
  );
  const callRows = await repo.queryRaw(
    `SELECT sf.label AS fromLabel, sf.metadata AS fromMeta,
            st.label AS toLabel, st.metadata AS toMeta
       FROM graph_edges e
       JOIN graph_nodes sf ON sf.id = e.from_node_id
       JOIN graph_nodes st ON st.id = e.to_node_id
      WHERE e.type = 'calls' AND sf.type = 'symbol' AND st.type = 'symbol'`,
  );
  const calls = callRows.map((row) =>
    edgeKey({
      from: `${JSON.parse(row.fromMeta as string).filePath}#${row.fromLabel}`,
      to: `${JSON.parse(row.toMeta as string).filePath}#${row.toLabel}`,
    }),
  );
  const importRows = await repo.queryRaw(
    `SELECT sf.label AS fromLabel, st.label AS toLabel
       FROM graph_edges e
       JOIN graph_nodes sf ON sf.id = e.from_node_id
       JOIN graph_nodes st ON st.id = e.to_node_id
      WHERE e.type = 'imports' AND sf.type = 'file' AND st.type = 'file'`,
  );
  const imports = importRows.map((row) =>
    edgeKey({ from: row.fromLabel as string, to: row.toLabel as string }),
  );
  return { calls: calls.sort(), imports: imports.sort(), symbols: Number(symbolRows[0]?.c ?? 0) };
}

const fixtures = fs
  .readdirSync(FIXTURES_DIR)
  .flatMap((language) =>
    fs
      .readdirSync(path.join(FIXTURES_DIR, language))
      .map((fixture) => path.join(language, fixture)),
  )
  .sort();

describe("call edges for languages without a dedicated resolver", () => {
  test("fixtures are discovered (the suite cannot pass vacuously)", () => {
    expect(fixtures.length).toBeGreaterThan(0);
  });

  for (const fixture of fixtures) {
    test(`${fixture}: calls and imports match the expected edges`, async () => {
      const fixtureDir = path.join(FIXTURES_DIR, fixture);
      const expected = JSON.parse(
        fs.readFileSync(path.join(fixtureDir, "expected-edges.json"), "utf8"),
      ) as ExpectedFile;
      const observed = await indexFixture(fixtureDir);
      expect(observed.symbols, "the graph has no symbol nodes").toBeGreaterThan(0);
      expect(observed.calls).toEqual(expected.calls.map(edgeKey).sort());
      expect(observed.imports).toEqual(expected.imports.map(edgeKey).sort());
    }, 30_000);
  }
});
