import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "bun:test";

import { createWebServer } from "../apps/web/src/server/index";
import { closeRegistryDb as closeWebRegistryDb } from "../apps/web/src/server/sqlite";
import {
  closeAllWorkspaceDbs,
  closeRegistryDb,
  createRegistryRepository,
} from "../packages/db/src/sqlite";
import { webRequest } from "./helpers/web-request";
import { rmTempDir } from "./helpers/temp-cleanup";

const app = createWebServer();
let tempDir: string;

beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "openez-web-metrics-"));
  process.env.AI_MEMORY_REGISTRY_DB_PATH = path.join(tempDir, "registry.sqlite");
  closeRegistryDb();
  closeWebRegistryDb();
  closeAllWorkspaceDbs();
});

afterEach(() => {
  closeAllWorkspaceDbs();
  closeWebRegistryDb();
  closeRegistryDb();
  rmTempDir(tempDir);
  delete process.env.AI_MEMORY_REGISTRY_DB_PATH;
});

async function workspace(id: string): Promise<string> {
  const root = path.join(tempDir, id);
  fs.mkdirSync(root, { recursive: true });
  await createRegistryRepository().createWorkspace({ id, name: `${id} project`, rootPath: root });
  return root;
}

describe("GET /api/metrics", () => {
  it("names the workspace the numbers belong to", async () => {
    await workspace("alpha");
    await workspace("beta");

    const first = await (await webRequest(app, "/api/metrics")).json();
    expect(first.workspaceId).toBeTruthy();
    expect(first.workspaceName).toBe(`${first.workspaceId} project`);

    const picked = await (await webRequest(app, "/api/metrics?workspaceId=beta")).json();
    expect(picked).toMatchObject({ workspaceId: "beta", workspaceName: "beta project" });
    expect(picked.totalQueries).toBe(0);
  });

  it("returns an error instead of zeros when the workspace database cannot be read", async () => {
    const root = await workspace("broken");
    // A file where the per-workspace data directory should be makes the database unreadable.
    fs.writeFileSync(path.join(root, ".openez"), "not a directory");

    const response = await webRequest(app, "/api/metrics?workspaceId=broken");
    const body = await response.json();

    expect(response.status).toBe(500);
    expect(body.error).toContain("Could not read query metrics");
    expect(body.totalQueries).toBeUndefined();
  });

  it("returns 404 for an unknown workspace", async () => {
    await workspace("alpha");
    const response = await webRequest(app, "/api/metrics?workspaceId=nope");
    expect(response.status).toBe(404);
  });
});
