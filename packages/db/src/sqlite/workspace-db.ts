import fs from "node:fs";
import path from "node:path";

import { getEmbeddedFile } from "@openez-graph/config";
import { drizzle } from "drizzle-orm/bun-sqlite";

import * as schema from "./schema";
import { createNativeDatabase } from "./database-loader";
import {
  CHUNKS_FTS_DDL,
  composeFtsSearchTextSql,
  repairChunksFts,
  FTS_STATE_KEY,
  setFtsState,
  FTS_SCHEMA_VERSION,
  FTS_VERSION_KEY,
  restoreFtsTriggerDefinitions,
} from "./fts-repository";
import { assertNotFilesystemRoot, assertSafeLocalDataDir } from "./utils";

const WORKSPACE_DB_DIR_NAME = ".openez";
const WORKSPACE_DB_FILE_NAME = "index.sqlite";

const dbCache = new Map<string, ReturnType<typeof drizzle>>();
const nativeCache = new Map<string, ReturnType<typeof createNativeDatabase>>();

// Resolve a bundled file (template.sqlite, registry-template.sqlite) that ships alongside the CLI binary.
export function resolveBundledFile(filename: string): string | null {
  // Standalone executable: the template is embedded in the binary.
  const embedded = getEmbeddedFile(filename);
  if (embedded) return embedded;
  const candidates = [
    // Bundled CLI: __dirname is dist/ → template sits next to cli.cjs
    path.join(__dirname, filename),
    // Bundled CLI alt: relative to process.argv[1] (same dir as cli.cjs)
    path.join(path.dirname(process.argv[1] || __filename), filename),
    // Dev: packages/db/src/sqlite/ → packages/db/<filename> (up 3)
    path.join(__dirname, "..", "..", "..", filename),
    // Fallback: cwd
    path.join(process.cwd(), filename),
    path.join(process.cwd(), "apps", "cli", "dist", filename),
  ];
  for (const c of candidates) {
    try {
      if (fs.existsSync(c)) return c;
    } catch {}
  }
  return null;
}

function getWorkspaceDbRaw(rootPath: string) {
  const dbDir = path.join(rootPath, WORKSPACE_DB_DIR_NAME);
  // A cloned repository could ship `.openez` as a symlink to redirect the index elsewhere.
  assertSafeLocalDataDir(dbDir);
  if (!fs.existsSync(dbDir)) {
    fs.mkdirSync(dbDir, { recursive: true, mode: 0o755 });
  }
  const dbPath = path.join(dbDir, WORKSPACE_DB_FILE_NAME);

  if (!fs.existsSync(dbPath)) {
    const template = resolveBundledFile("template.sqlite");
    if (template) {
      const tmpPath = `${dbPath}.${process.pid}.tmp`;
      try {
        // EXCL: never write through an entry that appeared after the data directory check.
        fs.copyFileSync(template, tmpPath, fs.constants.COPYFILE_EXCL);
        if (!fs.existsSync(dbPath)) fs.renameSync(tmpPath, dbPath);
        else fs.unlinkSync(tmpPath);
      } catch {
        try {
          fs.unlinkSync(tmpPath);
        } catch {}
      }
    }
  }

  const sqlite = createNativeDatabase(dbPath);
  sqlite.pragma("busy_timeout = 30000");
  sqlite.pragma("page_size = 16384");
  sqlite.pragma("journal_mode = WAL");
  sqlite.pragma("foreign_keys = ON");
  return { sqlite, db: drizzle(sqlite as any, { schema }) };
}

/** Whether `rootPath` already has a workspace database file. */
export function workspaceDbExists(rootPath: string): boolean {
  return fs.existsSync(path.join(rootPath, WORKSPACE_DB_DIR_NAME, WORKSPACE_DB_FILE_NAME));
}

/**
 * Create `targetRoot`'s workspace database as a copy of `sourceRoot`'s, for another checkout of
 * the same repository: an incremental index then only has to re-read the files that differ.
 * `VACUUM INTO` copies a consistent snapshot even while the source is being written. The copy is
 * pointed at the new root and keeps nothing that belongs to the source checkout: its notes,
 * query and run history, and its graph build number (which would make every graph build of the
 * new workspace look stale). Returns false, leaving nothing behind, when the target database
 * already exists or the copy fails.
 */
export function seedWorkspaceDb(sourceRoot: string, targetRoot: string): boolean {
  const sourceDir = path.join(sourceRoot, WORKSPACE_DB_DIR_NAME);
  const targetDir = path.join(targetRoot, WORKSPACE_DB_DIR_NAME);
  assertSafeLocalDataDir(sourceDir);
  assertSafeLocalDataDir(targetDir);
  const sourcePath = path.join(sourceDir, WORKSPACE_DB_FILE_NAME);
  const targetPath = path.join(targetDir, WORKSPACE_DB_FILE_NAME);
  if (!fs.existsSync(sourcePath) || fs.existsSync(targetPath)) return false;
  fs.mkdirSync(targetDir, { recursive: true, mode: 0o755 });
  const tmpPath = `${targetPath}.${process.pid}.seed`;
  try {
    const source = createNativeDatabase(sourcePath);
    try {
      source.pragma("busy_timeout = 30000");
      source.prepare("VACUUM INTO ?").run(tmpPath);
    } finally {
      (source as unknown as { close(): void }).close();
    }
    const copy = createNativeDatabase(tmpPath);
    try {
      const oldPrefix = `${sourceRoot}${path.sep}`;
      copy.exec("BEGIN");
      copy
        .prepare(
          "UPDATE documents SET absolute_path = ? || substr(absolute_path, ?) WHERE substr(absolute_path, 1, ?) = ?",
        )
        .run(`${targetRoot}${path.sep}`, oldPrefix.length + 1, oldPrefix.length, oldPrefix);
      copy.exec("DELETE FROM index_meta WHERE key = 'graph_build_epoch'");
      for (const table of ["memories", "query_logs", "index_runs", "graph_runs"]) {
        copy.exec(`DELETE FROM ${table}`);
      }
      copy.exec("COMMIT");
    } finally {
      (copy as unknown as { close(): void }).close();
    }
    if (fs.existsSync(targetPath)) {
      fs.rmSync(tmpPath, { force: true });
      return false;
    }
    fs.renameSync(tmpPath, targetPath);
    return true;
  } catch {
    for (const suffix of ["", "-wal", "-shm", "-journal"]) {
      fs.rmSync(`${tmpPath}${suffix}`, { force: true });
    }
    return false;
  }
}

export function getWorkspaceDb(rootPath: string) {
  const cached = dbCache.get(rootPath);
  if (cached) return cached;

  assertNotFilesystemRoot(rootPath);
  const { sqlite, db } = getWorkspaceDbRaw(rootPath);
  initializeWorkspaceSchema(sqlite);
  dbCache.set(rootPath, db);
  nativeCache.set(rootPath, sqlite);
  return db;
}

export function getWorkspaceNativeDb(rootPath: string) {
  const cached = nativeCache.get(rootPath);
  if (cached) return cached;
  getWorkspaceDb(rootPath);
  return nativeCache.get(rootPath)!;
}

export function closeWorkspaceDb(rootPath: string) {
  const native = nativeCache.get(rootPath);
  if (native) {
    try {
      native.close();
    } catch {
      // Already closed or closing in progress
    }
    nativeCache.delete(rootPath);
  }
  dbCache.delete(rootPath);
}

export function closeAllWorkspaceDbs() {
  for (const native of nativeCache.values()) {
    try {
      native.close();
    } catch {
      // Already closed or closing in progress
    }
  }
  nativeCache.clear();
  dbCache.clear();
}

// Active notes are listed with NOT EXISTS on supersedes_id; without an index that is quadratic.
const MEMORIES_SUPERSEDES_INDEX =
  "CREATE INDEX IF NOT EXISTS idx_memories_supersedes_id ON memories(supersedes_id)";

export function getFullWorkspaceDdl(): string {
  return (
    [
      ...getWorkspaceTableDefinitions(),
      "CREATE INDEX IF NOT EXISTS idx_chunks_document_id ON chunks(document_id)",
      "CREATE INDEX IF NOT EXISTS idx_chunks_content_hash ON chunks(content_hash)",
      "CREATE INDEX IF NOT EXISTS idx_graph_nodes_type ON graph_nodes(type)",
      "CREATE INDEX IF NOT EXISTS idx_graph_nodes_label ON graph_nodes(label)",
      "CREATE INDEX IF NOT EXISTS idx_graph_edges_to ON graph_edges(to_node_id)",
      "CREATE INDEX IF NOT EXISTS idx_graph_edges_type ON graph_edges(type)",
      "CREATE INDEX IF NOT EXISTS idx_embeddings_chunk_id ON embeddings(chunk_id)",
      "CREATE INDEX IF NOT EXISTS idx_embeddings_provider_model_hash ON embeddings(provider, model, input_hash)",
      "CREATE UNIQUE INDEX IF NOT EXISTS idx_embeddings_chunk_provider_model ON embeddings(chunk_id, provider, model)",
      "CREATE UNIQUE INDEX IF NOT EXISTS idx_graph_nodes_type_label ON graph_nodes(type, label) WHERE type != 'symbol'",
      "CREATE UNIQUE INDEX IF NOT EXISTS idx_graph_edges_from_to_type ON graph_edges(from_node_id, to_node_id, type)",
      MEMORIES_SUPERSEDES_INDEX,
      CHUNKS_FTS_DDL,
      `INSERT OR IGNORE INTO index_meta (key, value) VALUES ('${FTS_VERSION_KEY}', '${FTS_SCHEMA_VERSION}')`,
    ].join(";\n") + ";"
  );
}

/**
 * `chunks` as created now. `fts_key` is the rowid of the chunk's row in the contentless
 * `chunks_search`, which cannot store `id`. An INTEGER PRIMARY KEY keeps its values through VACUUM
 * (a plain rowid may change), and AUTOINCREMENT never hands a deleted chunk's key to a new one, so
 * an FTS row left behind while the triggers are down can never be mistaken for a new chunk's.
 */
function chunksTableSql(name: string): string {
  return `CREATE TABLE IF NOT EXISTS ${name} (
      fts_key INTEGER PRIMARY KEY AUTOINCREMENT,
      id TEXT NOT NULL UNIQUE,
      document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
      chunk_index INTEGER NOT NULL,
      heading TEXT,
      content TEXT NOT NULL,
      token_count INTEGER NOT NULL,
      content_hash TEXT NOT NULL,
      metadata TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    )`;
}

/**
 * Older versions keep full-text rows in `chunks_fts` (with a copy of every chunk's text, keyed by
 * `chunk_id`). The table has its own name here so that an older version opening this index finds
 * no `chunks_fts`, builds its own from `chunks` and works; `chunks_search` stays current meanwhile
 * through its own triggers.
 *
 * On open: drop any `chunks_fts` and its triggers (an index from before, or one an older version
 * used since), and mark full-text state dirty so the full consistency check runs. If `chunks` has
 * no `fts_key` (an index from before, or one whose `chunks` an older version recreated), rebuild
 * it with `fts_key`, keeping every chunk and its embeddings, and drop `chunks_search`, whose keys
 * no longer match; the caller then creates and fills it.
 */
function migrateChunksToFtsKey(sqlite: ReturnType<typeof createNativeDatabase>): void {
  const hasKey = (
    sqlite.prepare("PRAGMA table_info(chunks)").all() as Array<{ name: string }>
  ).some((column) => column.name === "fts_key");
  const hasLegacyFts = sqlite
    .prepare("SELECT 1 FROM sqlite_master WHERE name = 'chunks_fts'")
    .get();
  if (hasKey && !hasLegacyFts) return;
  const foreignKeysOn =
    (sqlite.prepare("PRAGMA foreign_keys").get() as { foreign_keys: number } | undefined)
      ?.foreign_keys === 1;
  // Dropping the old table must not cascade to embeddings; the pragma cannot change in a transaction.
  if (foreignKeysOn) sqlite.exec("PRAGMA foreign_keys = OFF");
  try {
    sqlite.exec("BEGIN IMMEDIATE");
    try {
      for (const trigger of ["chunks_fts_insert", "chunks_fts_delete", "chunks_fts_update"]) {
        sqlite.exec(`DROP TRIGGER IF EXISTS ${trigger}`);
      }
      sqlite.exec("DROP TABLE IF EXISTS chunks_fts");
      setFtsState(sqlite, "dirty");
      if (!hasKey) {
        for (const trigger of [
          "chunks_search_insert",
          "chunks_search_delete",
          "chunks_search_update",
        ]) {
          sqlite.exec(`DROP TRIGGER IF EXISTS ${trigger}`);
        }
        sqlite.exec("DROP TABLE IF EXISTS chunks_search");
        sqlite.exec(chunksTableSql("chunks_rebuilt"));
        sqlite.exec(`INSERT INTO chunks_rebuilt (fts_key, id, document_id, chunk_index, heading,
            content, token_count, content_hash, metadata, created_at, updated_at)
          SELECT rowid, id, document_id, chunk_index, heading, content, token_count, content_hash,
            metadata, created_at, updated_at FROM chunks ORDER BY rowid`);
        sqlite.exec("DROP TABLE chunks");
        sqlite.exec("ALTER TABLE chunks_rebuilt RENAME TO chunks");
      }
      sqlite.exec("COMMIT");
    } catch (error) {
      sqlite.exec("ROLLBACK");
      throw error;
    }
  } finally {
    if (foreignKeysOn) sqlite.exec("PRAGMA foreign_keys = ON");
  }
}

export function initializeWorkspaceSchema(sqlite: ReturnType<typeof createNativeDatabase>) {
  const tableExists =
    (
      sqlite
        .prepare("SELECT count(*) as c FROM sqlite_master WHERE type='table' AND name='documents'")
        .get() as { c: number }
    ).c > 0;

  if (tableExists) {
    const hasIndexMeta =
      (
        sqlite
          .prepare(
            "SELECT count(*) as c FROM sqlite_master WHERE type='table' AND name='index_meta'",
          )
          .get() as { c: number }
      ).c > 0;
    if (!hasIndexMeta) {
      sqlite.exec(
        `CREATE TABLE IF NOT EXISTS index_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)`,
      );
    }

    migrateChunksToFtsKey(sqlite);

    const ftsState = (
      sqlite.prepare("SELECT value FROM index_meta WHERE key = ?").get(FTS_STATE_KEY) as
        | { value: string }
        | undefined
    )?.value;
    const hasFts =
      (
        sqlite
          .prepare(
            "SELECT count(*) as c FROM sqlite_master WHERE type='table' AND name='chunks_search'",
          )
          .get() as { c: number }
      ).c > 0;
    if (!hasFts) {
      sqlite.exec(CHUNKS_FTS_DDL);
      // Backfill existing chunks into the newly created FTS table.
      sqlite.exec(`
        INSERT INTO chunks_search (rowid, path, heading, language, search_text)
        SELECT c.fts_key, d.path, coalesce(c.heading, ''),
          coalesce(d.language, ''),
          ${composeFtsSearchTextSql("c.metadata", "c.content")}
        FROM chunks c
        INNER JOIN documents d ON d.id = c.document_id;
      `);
      // The backfill already used the current text policy; don't repeat it on the first query.
      sqlite
        .prepare("INSERT OR REPLACE INTO index_meta (key, value) VALUES (?, ?)")
        .run(FTS_VERSION_KEY, FTS_SCHEMA_VERSION);
    } else {
      // FTS table already exists — but indexing may have been interrupted
      // (triggers were down, process crashed before restore). Backfill any
      // chunks that exist in the chunks table but are missing from FTS,
      // and remove orphaned FTS rows whose chunks were deleted.
      //
      // Quick count check first: if chunks and FTS row counts differ, repair
      // immediately. Equal counts are not sufficient: an interrupted write
      // can replace one chunk while FTS still contains the old ID.
      const chunkCount = (sqlite.prepare("SELECT count(*) as c FROM chunks").get() as { c: number })
        .c;
      const ftsCount = (
        sqlite.prepare("SELECT count(*) as c FROM chunks_search").get() as { c: number }
      ).c;
      let ftsInSync = chunkCount === ftsCount;
      // The full check scans the whole FTS table (0.2 s on a 45k-chunk index), so it runs only
      // when the last write that dropped the triggers may not have finished.
      if (ftsInSync && ftsState !== "clean") {
        // FTS rowids are unique, so equal counts and no orphan mean one row per chunk.
        const orphans = sqlite
          .prepare(
            `SELECT count(*) AS c FROM chunks_search f
             WHERE NOT EXISTS (SELECT 1 FROM chunks c WHERE c.fts_key = f.rowid)`,
          )
          .get() as { c: number };
        ftsInSync = orphans.c === 0;
      }
      if (!ftsInSync) {
        repairChunksFts(sqlite);
      }
    }

    const hasTypeLabelIdx =
      (
        sqlite
          .prepare(
            "SELECT count(*) as c FROM sqlite_master WHERE type='index' AND name='idx_graph_nodes_type_label'",
          )
          .get() as { c: number }
      ).c > 0;
    if (!hasTypeLabelIdx) {
      try {
        sqlite.exec(
          `CREATE UNIQUE INDEX idx_graph_nodes_type_label ON graph_nodes(type, label) WHERE type != 'symbol'`,
        );
      } catch {}
    }
    const hasEdgeIdx =
      (
        sqlite
          .prepare(
            "SELECT count(*) as c FROM sqlite_master WHERE type='index' AND name='idx_graph_edges_from_to_type'",
          )
          .get() as { c: number }
      ).c > 0;
    if (!hasEdgeIdx) {
      // Deduplicate legacy edges before creating the unique index.
      sqlite.exec(`
        DELETE FROM graph_edges
        WHERE id NOT IN (
          SELECT id FROM (
            SELECT id, ROW_NUMBER() OVER (
              PARTITION BY from_node_id, to_node_id, type
              ORDER BY created_at DESC, id
            ) AS rn
            FROM graph_edges
          )
          WHERE rn = 1
        );
      `);
      sqlite.exec(
        `CREATE UNIQUE INDEX IF NOT EXISTS idx_graph_edges_from_to_type ON graph_edges(from_node_id, to_node_id, type)`,
      );
    }

    // Superseded by the unique idx_graph_edges_from_to_type, whose first column is
    // from_node_id; the planner uses it for the same lookups.
    sqlite.exec("DROP INDEX IF EXISTS idx_graph_edges_from");

    migrateQueryLogColumns(sqlite);
    migrateEmbeddingColumns(sqlite);
    migrateEmbeddingToBlob(sqlite);
    migrateEmbeddingDedup(sqlite);
    sqlite.exec(MEMORIES_SUPERSEDES_INDEX);

    const hasParsedDocs =
      (
        sqlite
          .prepare(
            "SELECT count(*) as c FROM sqlite_master WHERE type='table' AND name='parsed_documents'",
          )
          .get() as { c: number }
      ).c > 0;
    if (!hasParsedDocs) {
      sqlite.exec(`CREATE TABLE IF NOT EXISTS parsed_documents (
        document_id TEXT PRIMARY KEY REFERENCES documents(id) ON DELETE CASCADE,
        content_hash TEXT NOT NULL,
        symbols TEXT,
        imports TEXT,
        calls TEXT,
        called_identifiers TEXT,
        parser_version TEXT,
        parsed_at INTEGER NOT NULL
      )`);
    } else {
      // Add called_identifiers and parser_version columns to existing
      // parsed_documents tables created before these fields existed.
      const parsedCols = new Set(
        (
          sqlite.prepare("PRAGMA table_info(parsed_documents)").all() as Array<{ name: string }>
        ).map((row) => row.name),
      );
      if (!parsedCols.has("called_identifiers")) {
        sqlite.exec("ALTER TABLE parsed_documents ADD COLUMN called_identifiers TEXT");
      }
      if (!parsedCols.has("parser_version")) {
        sqlite.exec("ALTER TABLE parsed_documents ADD COLUMN parser_version TEXT");
      }
    }

    // Ensure FTS triggers exist (may be missing on DBs created before triggers
    // were added, or on fresh DBs that only ran getFullWorkspaceDdl).
    restoreFtsTriggerDefinitions(sqlite);
    if (ftsState !== "clean") setFtsState(sqlite, "clean");
    return;
  }

  sqlite.exec(getFullWorkspaceDdl());
  migrateQueryLogColumns(sqlite);
  migrateEmbeddingColumns(sqlite);
  migrateEmbeddingToBlob(sqlite);
  migrateEmbeddingDedup(sqlite);

  // Create FTS triggers — getFullWorkspaceDdl creates the chunks_search table but
  // not the triggers that auto-populate it on INSERT/DELETE/UPDATE.
  restoreFtsTriggerDefinitions(sqlite);
  setFtsState(sqlite, "clean");
}

function migrateQueryLogColumns(sqlite: ReturnType<typeof createNativeDatabase>) {
  const columns = new Set(
    (sqlite.prepare("PRAGMA table_info(query_logs)").all() as Array<{ name: string }>).map(
      (row) => row.name,
    ),
  );

  if (!columns.has("tokens_returned")) {
    sqlite.exec("ALTER TABLE query_logs ADD COLUMN tokens_returned INTEGER NOT NULL DEFAULT 0");
  }
  if (!columns.has("tokens_saved")) {
    sqlite.exec("ALTER TABLE query_logs ADD COLUMN tokens_saved INTEGER NOT NULL DEFAULT 0");
  }
  if (!columns.has("files_scanned")) {
    sqlite.exec("ALTER TABLE query_logs ADD COLUMN files_scanned INTEGER NOT NULL DEFAULT 0");
  }
}

function migrateEmbeddingColumns(sqlite: ReturnType<typeof createNativeDatabase>) {
  const columns = new Set(
    (sqlite.prepare("PRAGMA table_info(embeddings)").all() as Array<{ name: string }>).map(
      (row) => row.name,
    ),
  );

  if (!columns.has("input_hash")) {
    sqlite.exec("ALTER TABLE embeddings ADD COLUMN input_hash TEXT");
  }
}

function migrateEmbeddingDedup(sqlite: ReturnType<typeof createNativeDatabase>) {
  const embeddingColumn = (
    sqlite.prepare("PRAGMA table_info(embeddings)").all() as Array<{ name: string; type: string }>
  ).find((column) => column.name === "embedding");
  if (embeddingColumn?.type.toUpperCase() === "TEXT") return;

  // Ensure the provider/model/hash lookup index exists for fast duplicate detection.
  sqlite.exec(
    "CREATE INDEX IF NOT EXISTS idx_embeddings_provider_model_hash ON embeddings(provider, model, input_hash)",
  );
  sqlite.exec("CREATE INDEX IF NOT EXISTS idx_embeddings_chunk_id ON embeddings(chunk_id)");

  // Skip dedup on empty table — window function is expensive even with 0 rows.
  const count = (sqlite.prepare("SELECT count(*) as c FROM embeddings").get() as { c: number }).c;
  if (count === 0) {
    sqlite.exec(
      "CREATE UNIQUE INDEX IF NOT EXISTS idx_embeddings_chunk_provider_model ON embeddings(chunk_id, provider, model)",
    );
    return;
  }

  // Remove duplicate derived vectors before enforcing their logical identity.
  sqlite.transaction(() => {
    sqlite.exec(`
      DELETE FROM embeddings
      WHERE id NOT IN (
        SELECT id FROM (
          SELECT id, ROW_NUMBER() OVER (
            PARTITION BY chunk_id, provider, model
            ORDER BY (input_hash IS NOT NULL) DESC, created_at DESC, id
          ) AS row_number
          FROM embeddings
        )
        WHERE row_number = 1
      );
    `);
    sqlite.exec(`
      CREATE UNIQUE INDEX IF NOT EXISTS idx_embeddings_chunk_provider_model
      ON embeddings(chunk_id, provider, model)
    `);
  })();
}

function migrateEmbeddingToBlob(sqlite: ReturnType<typeof createNativeDatabase>) {
  const info = sqlite.prepare("PRAGMA table_info(embeddings)").all() as Array<{
    name: string;
    type: string;
  }>;
  const embeddingCol = info.find((c) => c.name === "embedding");
  if (embeddingCol && embeddingCol.type.toUpperCase() === "TEXT") {
    // Legacy TEXT embeddings are preserved — do NOT drop or recreate the
    // table on every DB open. Instead, record the legacy format in
    // index_meta so the retrieval layer can skip vector search (defer to
    // FTS) until an explicit `openez reindex` rebuilds embeddings as BLOB.
    // The reindex path calls `resetIndexArtifacts()` which drops all rows
    // and recreates the embeddings table with the current BLOB schema.
    const existing = sqlite
      .prepare("SELECT value FROM index_meta WHERE key = 'embedding_format'")
      .get() as { value: string } | undefined;
    if (!existing) {
      sqlite
        .prepare(
          "INSERT OR REPLACE INTO index_meta (key, value) VALUES ('embedding_format', 'text')",
        )
        .run();
      console.error(
        "[openez] Workspace has legacy TEXT embeddings. Vector search is disabled until 'openez reindex <path>' rebuilds them as BLOB.",
      );
    }
  }
}

function getWorkspaceTableDefinitions(): string[] {
  return [
    `CREATE TABLE IF NOT EXISTS documents (
      id TEXT PRIMARY KEY,
      path TEXT NOT NULL UNIQUE,
      absolute_path TEXT NOT NULL,
      kind TEXT NOT NULL,
      language TEXT,
      content_hash TEXT NOT NULL,
      size_bytes INTEGER NOT NULL,
      mtime_ms INTEGER NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    )`,
    chunksTableSql("chunks"),
    `CREATE TABLE IF NOT EXISTS embeddings (
      id TEXT PRIMARY KEY,
      chunk_id TEXT NOT NULL REFERENCES chunks(id) ON DELETE CASCADE,
      provider TEXT NOT NULL,
      model TEXT NOT NULL,
      dimensions INTEGER NOT NULL,
      embedding BLOB NOT NULL,
      input_hash TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    )`,
    `CREATE TABLE IF NOT EXISTS graph_nodes (
      id TEXT PRIMARY KEY,
      type TEXT NOT NULL,
      label TEXT NOT NULL,
      ref_id TEXT,
      metadata TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    )`,
    `CREATE TABLE IF NOT EXISTS graph_edges (
      id TEXT PRIMARY KEY,
      from_node_id TEXT NOT NULL REFERENCES graph_nodes(id) ON DELETE CASCADE,
      to_node_id TEXT NOT NULL REFERENCES graph_nodes(id) ON DELETE CASCADE,
      type TEXT NOT NULL,
      weight INTEGER NOT NULL DEFAULT 1,
      metadata TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    )`,
    `CREATE TABLE IF NOT EXISTS index_runs (
      id TEXT PRIMARY KEY,
      mode TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      files_scanned INTEGER NOT NULL DEFAULT 0,
      files_updated INTEGER NOT NULL DEFAULT 0,
      chunks_written INTEGER NOT NULL DEFAULT 0,
      embeddings_written INTEGER NOT NULL DEFAULT 0,
      error_message TEXT,
      stats TEXT DEFAULT '{}',
      started_at TEXT NOT NULL DEFAULT (datetime('now')),
      finished_at TEXT
    )`,
    `CREATE TABLE IF NOT EXISTS graph_runs (
      id TEXT PRIMARY KEY,
      mode TEXT NOT NULL DEFAULT 'incremental',
      status TEXT NOT NULL DEFAULT 'pending',
      nodes_created INTEGER NOT NULL DEFAULT 0,
      edges_created INTEGER NOT NULL DEFAULT 0,
      error_message TEXT,
      stats TEXT DEFAULT '{}',
      started_at TEXT NOT NULL DEFAULT (datetime('now')),
      finished_at TEXT
    )`,
    `CREATE TABLE IF NOT EXISTS query_logs (
      id TEXT PRIMARY KEY,
      query TEXT NOT NULL,
      mode TEXT NOT NULL,
      result_count INTEGER NOT NULL DEFAULT 0,
      tokens_returned INTEGER NOT NULL DEFAULT 0,
      tokens_saved INTEGER NOT NULL DEFAULT 0,
      files_scanned INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    )`,
    `CREATE TABLE IF NOT EXISTS memories (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      content TEXT NOT NULL,
      tags TEXT NOT NULL DEFAULT '',
      source TEXT NOT NULL,
      supersedes_id TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    )`,
    `CREATE TABLE IF NOT EXISTS index_meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS parsed_documents (
      document_id TEXT PRIMARY KEY REFERENCES documents(id) ON DELETE CASCADE,
      content_hash TEXT NOT NULL,
      symbols TEXT,
      imports TEXT,
      calls TEXT,
      called_identifiers TEXT,
      parser_version TEXT,
      parsed_at INTEGER NOT NULL
    )`,
  ];
}
