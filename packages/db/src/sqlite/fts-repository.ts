import type { NativeDatabase } from "./shared-types";
import { safeParseJson, sanitizeFtsQuery } from "./utils";

export const FTS_SCHEMA_VERSION = "3";

/**
 * The full-text table stores only its index, not a copy of the text (chunks already hold it), and
 * each row's rowid is its chunk's `fts_key`. Rows are deleted by rowid, which takes an index
 * lookup where the old `chunk_id` column took a scan of the whole table.
 */
export const CHUNKS_FTS_DDL =
  "CREATE VIRTUAL TABLE IF NOT EXISTS chunks_fts USING fts5(path, heading, language, search_text, content = '', contentless_delete = 1, tokenize = 'unicode61')";

/**
 * `index_meta` key: "clean" while chunks_fts is known to match chunks with its triggers in place.
 * Whatever drops the triggers marks it "dirty" first (in the same transaction, when there is one),
 * so opening the database runs the full FTS consistency check only after a write that may have
 * been interrupted.
 */
export const FTS_STATE_KEY = "fts_state";

export function setFtsState(native: NativeDatabase, state: "clean" | "dirty"): void {
  native
    .prepare("INSERT OR REPLACE INTO index_meta (key, value) VALUES (?, ?)")
    .run(FTS_STATE_KEY, state);
}

export function composeFtsSearchText(content: string, metadata: string): string {
  const parsed = safeParseJson(metadata, {}) as { searchText?: unknown };
  const searchText = typeof parsed.searchText === "string" ? parsed.searchText.trim() : "";
  return searchText ? `${searchText}\n${content}` : content;
}

export function composeFtsSearchTextSql(metadata: string, content: string): string {
  const normalizedSearchText = `CASE
    WHEN json_valid(${metadata}) THEN CASE
      WHEN json_type(${metadata}, '$.searchText') = 'text'
        THEN trim(
          json_extract(${metadata}, '$.searchText'),
          char(9, 10, 11, 12, 13, 32, 160, 5760, 8192, 8193, 8194, 8195, 8196, 8197, 8198,
            8199, 8200, 8201, 8202, 8232, 8233, 8239, 8287, 12288, 65279)
        )
      ELSE ''
    END
    ELSE ''
  END`;
  return `coalesce(nullif(${normalizedSearchText}, '') || char(10), '') || ${content}`;
}

export function deleteStaleFtsRows(native: NativeDatabase): void {
  native.exec("DELETE FROM chunks_fts WHERE rowid NOT IN (SELECT fts_key FROM chunks)");
}

export function repairChunksFts(native: NativeDatabase): void {
  deleteStaleFtsRows(native);
  native.exec(`
    INSERT INTO chunks_fts (rowid, path, heading, language, search_text)
    SELECT c.fts_key, d.path, coalesce(c.heading, ''), coalesce(d.language, ''),
      ${composeFtsSearchTextSql("c.metadata", "c.content")}
    FROM chunks c
    INNER JOIN documents d ON d.id = c.document_id
    WHERE c.fts_key NOT IN (SELECT rowid FROM chunks_fts)
  `);
}

/**
 * Prepared statements used by the FTS operations.
 *
 * These are prepared once in `createWorkspaceRepository()` (the facade in
 * `workspace-repository.ts`) and reused across thousands of calls. Only the
 * statements needed by this module are declared here; the remaining
 * statements are declared in the other split repository modules
 * (`document-repository.ts`, `graph-ops-shared.ts`, `embedding-repository.ts`).
 */
export interface FtsStmts {
  insertFtsRow: ReturnType<NativeDatabase["prepare"]>;
}

/**
 * Dependencies that the FTS lifecycle methods need from the parent repository.
 *
 * `ensureFtsReady` reads/writes the `index_meta` table via `getMeta`/`setMeta`
 * (which are defined in the `workspace-repository.ts` facade). Passing them in
 * keeps the FTS module decoupled from the meta/lifecycle operations.
 */
export interface FtsOpsDeps {
  getMeta: (key: string) => string | null;
  setMeta: (key: string, value: string) => void;
}

/**
 * Factory for full-text-search and FTS lifecycle operations extracted from
 * `createWorkspaceRepository()`.
 *
 * Behavior is identical to the original inline implementations — this is a
 * pure code-move. `ensureFtsReady` and `restoreFtsTriggers` depend on
 * `getMeta`/`setMeta` from the parent repository; those are passed in via
 * `deps` to avoid a circular dependency on the meta/lifecycle module.
 */
export function createFtsOps(native: NativeDatabase, stmts: FtsStmts, deps: FtsOpsDeps) {
  return {
    // ── Chunk Operations (FTS bulk insert) ──

    async bulkInsertFts(
      inputs: Array<{
        chunkId: string;
        path: string;
        heading: string | null;
        language: string | null;
        content: string;
        metadata: string;
      }>,
    ): Promise<void> {
      if (inputs.length === 0) return;
      const BATCH = 2000;
      for (let i = 0; i < inputs.length; i += BATCH) {
        const batch = inputs.slice(i, i + BATCH);
        const keys = new Map(
          (
            native
              .prepare(
                `SELECT id, fts_key FROM chunks WHERE id IN (${batch.map(() => "?").join(",")})`,
              )
              .all(...batch.map((item) => item.chunkId)) as Array<{ id: string; fts_key: number }>
          ).map((row) => [row.id, row.fts_key]),
        );
        const placeholders = batch.map(() => "(?, ?, ?, ?, ?)").join(",");
        const params: unknown[] = [];
        for (const item of batch) {
          const key = keys.get(item.chunkId);
          if (key === undefined) throw new Error(`No chunk ${item.chunkId} for its FTS row`);
          const searchText = composeFtsSearchText(item.content, item.metadata);
          params.push(key, item.path, item.heading ?? "", item.language ?? "", searchText);
        }
        native
          .prepare(
            `INSERT INTO chunks_fts (rowid, path, heading, language, search_text) VALUES ${placeholders}`,
          )
          .run(...params);
      }
    },

    // ── Full-Text Search ──

    async fullTextSearch(query: string, limit: number) {
      const ftsQuery = sanitizeFtsQuery(query);
      if (!ftsQuery) return [];

      this.ensureFtsReady();

      const rows = native
        .prepare(
          `SELECT
            chunks.id, chunks.content, chunks.heading, chunks.metadata,
            documents.path,
            bm25(chunks_fts, 4, 3, 1.5, 2)
              * CASE
                  WHEN documents.path GLOB '*.gen.*' THEN 0.5
                  WHEN documents.path LIKE 'tests/%' OR documents.path LIKE '%/__tests__/%' OR documents.path GLOB '*.test.*' THEN 0.8
                  WHEN documents.kind = 'code' THEN 1.35
                  ELSE 1
                END AS bm25_score
           FROM chunks_fts
           INNER JOIN chunks ON chunks.fts_key = chunks_fts.rowid
           INNER JOIN documents ON documents.id = chunks.document_id
           WHERE chunks_fts MATCH ?
           ORDER BY bm25_score ASC, documents.path, chunks.chunk_index
           LIMIT ?`,
        )
        .all(ftsQuery, limit * 5) as Array<Record<string, unknown>>;

      const seenPaths = new Set<string>();
      return rows
        .map((row) => {
          const bm25 = Number(row.bm25_score ?? 0);
          // Convert bm25 (lower = better) to a 0-1 score (higher = better)
          const score = -bm25;
          return {
            id: String(row.id),
            path: String(row.path),
            content: String(row.content),
            score,
            heading: row.heading ? String(row.heading) : null,
            metadata: safeParseJson(String(row.metadata ?? ""), {}) as Record<string, unknown>,
          };
        })
        .filter((row) => {
          if (seenPaths.has(row.path)) return false;
          seenPaths.add(row.path);
          return true;
        })
        .slice(0, limit);
    },

    dropFtsTriggers(): void {
      setFtsState(native, "dirty");
      native.exec("DROP TRIGGER IF EXISTS chunks_fts_insert");
      native.exec("DROP TRIGGER IF EXISTS chunks_fts_delete");
      native.exec("DROP TRIGGER IF EXISTS chunks_fts_update");
    },

    dropNonUniqueIndexes(): void {
      native.exec("DROP INDEX IF EXISTS idx_chunks_document_id");
      native.exec("DROP INDEX IF EXISTS idx_chunks_content_hash");
      native.exec("DROP INDEX IF EXISTS idx_graph_nodes_type");
      native.exec("DROP INDEX IF EXISTS idx_graph_nodes_label");
      native.exec("DROP INDEX IF EXISTS idx_graph_edges_to");
      native.exec("DROP INDEX IF EXISTS idx_graph_edges_type");
      native.exec("DROP INDEX IF EXISTS idx_embeddings_chunk_id");
    },

    restoreNonUniqueIndexes(): void {
      native.exec("CREATE INDEX IF NOT EXISTS idx_chunks_document_id ON chunks(document_id)");
      native.exec("CREATE INDEX IF NOT EXISTS idx_chunks_content_hash ON chunks(content_hash)");
      native.exec("CREATE INDEX IF NOT EXISTS idx_graph_nodes_type ON graph_nodes(type)");
      native.exec("CREATE INDEX IF NOT EXISTS idx_graph_nodes_label ON graph_nodes(label)");
      native.exec("CREATE INDEX IF NOT EXISTS idx_graph_edges_to ON graph_edges(to_node_id)");
      native.exec("CREATE INDEX IF NOT EXISTS idx_graph_edges_type ON graph_edges(type)");
      native.exec("CREATE INDEX IF NOT EXISTS idx_embeddings_chunk_id ON embeddings(chunk_id)");
    },

    insertFtsBatch(
      rows: Array<{
        chunkId: string;
        path: string;
        heading: string;
        language: string;
        content: string;
        metadata: string;
      }>,
    ): void {
      if (rows.length === 0) return;
      const BATCH = 500;
      for (let i = 0; i < rows.length; i += BATCH) {
        const batch = rows.slice(i, i + BATCH);
        const placeholders = batch.map(() => "(?, ?, ?, ?, ?)").join(",");
        const params: unknown[] = [];
        for (const r of batch) {
          params.push(
            r.chunkId,
            r.path,
            r.heading,
            r.language,
            composeFtsSearchText(r.content, r.metadata),
          );
        }
        native
          .prepare(
            `INSERT INTO chunks_fts (chunk_id, path, heading, language, search_text) VALUES ${placeholders}`,
          )
          .run(...params);
      }
    },

    streamFtsRow(input: {
      chunkId: string;
      path: string;
      heading: string;
      language: string;
      content: string;
      metadata: string;
    }): void {
      stmts.insertFtsRow.run(
        input.path,
        input.heading,
        input.language,
        composeFtsSearchText(input.content, input.metadata),
        input.chunkId,
      );
    },

    ensureFtsReady(): void {
      if (deps.getMeta("fts_schema_version") === FTS_SCHEMA_VERSION) return;
      native.exec("BEGIN IMMEDIATE");
      try {
        if (deps.getMeta("fts_schema_version") === FTS_SCHEMA_VERSION) {
          native.exec("COMMIT");
          return;
        }
        native.exec("INSERT INTO chunks_fts (chunks_fts) VALUES ('delete-all')");
        native.exec(`
          INSERT INTO chunks_fts (rowid, path, heading, language, search_text)
          SELECT c.fts_key, d.path, coalesce(c.heading, ''), coalesce(d.language, ''),
            ${composeFtsSearchTextSql("c.metadata", "c.content")}
          FROM chunks c
          JOIN documents d ON d.id = c.document_id;
        `);

        restoreFtsTriggerDefinitions(native, { withinTransaction: true });
        deps.setMeta("fts_schema_version", FTS_SCHEMA_VERSION);
        native.exec("COMMIT");
      } catch (error) {
        try {
          native.exec("ROLLBACK");
        } catch {}
        throw error;
      }
    },

    hasLegacyEmbeddings(): boolean {
      return deps.getMeta("embedding_format") === "text";
    },

    restoreFtsTriggers(): void {
      repairChunksFts(native);
      restoreFtsTriggerDefinitions(native);
      setFtsState(native, "clean");
    },

    deleteStaleFtsRows(): void {
      deleteStaleFtsRows(native);
    },

    deleteFtsRowsOfDocument(documentId: string): void {
      native
        .prepare(
          "DELETE FROM chunks_fts WHERE rowid IN (SELECT fts_key FROM chunks WHERE document_id = ?)",
        )
        .run(documentId);
    },

    restoreFtsTriggersOnly(options?: { withinTransaction?: boolean }): void {
      restoreFtsTriggerDefinitions(native, options);
      setFtsState(native, "clean");
    },

    // ── Reset ──

    resetIndexArtifacts(): void {
      // Drop the FTS triggers before deleting chunks: dropping the whole FTS table is cheaper
      // than a triggered delete per chunk.
      setFtsState(native, "dirty");
      native.exec("DROP TRIGGER IF EXISTS chunks_fts_insert");
      native.exec("DROP TRIGGER IF EXISTS chunks_fts_delete");
      native.exec("DROP TRIGGER IF EXISTS chunks_fts_update");
      // Drop and recreate the FTS table directly — cheaper than 92K triggered
      // row deletes and avoids rebuilding the FTS index incrementally.
      native.exec("DROP TABLE IF EXISTS chunks_fts");
      native.exec(CHUNKS_FTS_DDL);
      native.exec("DELETE FROM graph_edges");
      native.exec("DELETE FROM graph_nodes");
      native.exec("DELETE FROM chunks");
      native.exec("DELETE FROM documents");
      // Recreate embeddings table with current BLOB schema. This handles
      // legacy TEXT embeddings: DROP the old table and CREATE with BLOB
      // column type so reindex can insert new BLOB embeddings.
      native.exec("DROP TABLE IF EXISTS embeddings");
      native.exec(`CREATE TABLE embeddings (
        id TEXT PRIMARY KEY,
        chunk_id TEXT NOT NULL REFERENCES chunks(id) ON DELETE CASCADE,
        provider TEXT NOT NULL,
        model TEXT NOT NULL,
        dimensions INTEGER NOT NULL,
        embedding BLOB NOT NULL,
        input_hash TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      )`);
      native.exec("CREATE INDEX IF NOT EXISTS idx_embeddings_chunk_id ON embeddings(chunk_id)");
      native.exec(
        "CREATE INDEX IF NOT EXISTS idx_embeddings_provider_model_hash ON embeddings(provider, model, input_hash)",
      );
      native.exec(
        "CREATE UNIQUE INDEX IF NOT EXISTS idx_embeddings_chunk_provider_model ON embeddings(chunk_id, provider, model)",
      );
      // A full rebuild starts a new graph fencing sequence and restores BLOB search.
      native.exec("DELETE FROM index_meta WHERE key IN ('embedding_format', 'graph_build_epoch')");
    },
  };
}

/** The three triggers that keep chunks_fts in step with chunks, as SQLite stores them. */
function ftsTriggerDefinitions(): Record<string, string> {
  const insertRow = `INSERT INTO chunks_fts (rowid, path, heading, language, search_text)
        SELECT new.fts_key, documents.path, coalesce(new.heading, ''),
          coalesce(documents.language, ''),
          ${composeFtsSearchTextSql("new.metadata", "new.content")}
        FROM documents WHERE documents.id = new.document_id;`;
  return {
    chunks_fts_insert: `CREATE TRIGGER chunks_fts_insert AFTER INSERT ON chunks
      BEGIN
        ${insertRow}
      END`,
    chunks_fts_delete: `CREATE TRIGGER chunks_fts_delete AFTER DELETE ON chunks
      BEGIN
        DELETE FROM chunks_fts WHERE rowid = old.fts_key;
      END`,
    chunks_fts_update: `CREATE TRIGGER chunks_fts_update AFTER UPDATE ON chunks
      BEGIN
        DELETE FROM chunks_fts WHERE rowid = old.fts_key;
        ${insertRow}
      END`,
  };
}

/**
 * Creates the chunks_fts triggers, replacing any whose definition is out of date. When all three
 * are already current it writes nothing, so opening an index to read it (`openez memory list`, a
 * query) leaves the file untouched.
 */
export function restoreFtsTriggerDefinitions(
  native: NativeDatabase,
  options: { withinTransaction?: boolean } = {},
): void {
  const definitions = ftsTriggerDefinitions();
  const stored = new Map(
    (
      native
        .prepare(
          "SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'chunks'",
        )
        .all() as Array<{ name: string; sql: string | null }>
    ).map((row) => [row.name, row.sql]),
  );
  if (Object.entries(definitions).every(([name, sql]) => stored.get(name) === sql)) return;

  const replaceDefinitions = () => {
    // Recreate rather than IF NOT EXISTS so stale trigger definitions are upgraded.
    for (const [name, sql] of Object.entries(definitions)) {
      native.exec(`DROP TRIGGER IF EXISTS ${name}`);
      native.exec(sql);
    }
  };

  if (options.withinTransaction) {
    replaceDefinitions();
    return;
  }

  native.exec("BEGIN IMMEDIATE");
  try {
    replaceDefinitions();
    native.exec("COMMIT");
  } catch (error) {
    try {
      native.exec("ROLLBACK");
    } catch {}
    throw error;
  }
}
