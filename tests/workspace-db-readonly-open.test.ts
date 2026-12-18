import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { createNativeDatabase } from "../packages/db/src/sqlite/database-loader";
import { initializeWorkspaceSchema } from "../packages/db/src/sqlite/workspace-db";

const fileHash = (file: string) => createHash("sha256").update(fs.readFileSync(file)).digest("hex");

describe("opening an existing index", () => {
  let tmpDir: string;
  let dbPath: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "openez-open-"));
    dbPath = path.join(tmpDir, "index.sqlite");
    const db = createNativeDatabase(dbPath);
    initializeWorkspaceSchema(db);
    db.close();
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  test("writes nothing when the schema and FTS triggers are current", () => {
    const before = fileHash(dbPath);
    const db = createNativeDatabase(dbPath);
    const schemaVersion = db.prepare("PRAGMA schema_version").get();
    initializeWorkspaceSchema(db);
    expect(db.prepare("PRAGMA schema_version").get()).toEqual(schemaVersion);
    db.close();
    expect(fileHash(dbPath)).toBe(before);
  });

  test("still replaces an out-of-date FTS trigger", () => {
    const db = createNativeDatabase(dbPath);
    db.exec("DROP TRIGGER chunks_search_delete");
    db.exec("CREATE TRIGGER chunks_search_delete AFTER DELETE ON chunks BEGIN SELECT 1; END");
    initializeWorkspaceSchema(db);
    const sql = (
      db
        .prepare(
          "SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = 'chunks_search_delete'",
        )
        .get() as { sql: string }
    ).sql;
    db.close();
    expect(sql).toContain("DELETE FROM chunks_search WHERE rowid = old.fts_key");
  });
});
