import type { NativeDatabase } from "./shared-types";

/** Edge types the architecture report reads. `defines` is implied by a symbol's file path. */
export const ARCHITECTURE_EDGE_TYPES = ["imports", "calls", "extends", "implements"] as const;

export interface ArchitectureGraphFile {
  id: string;
  path: string;
  language: string;
}

export interface ArchitectureGraphSymbol {
  id: string;
  label: string;
  filePath: string;
  kind: string;
}

export interface ArchitectureGraphEdge {
  from: string;
  to: string;
  type: string;
}

export interface ArchitectureGraph {
  files: ArchitectureGraphFile[];
  symbols: ArchitectureGraphSymbol[];
  edges: ArchitectureGraphEdge[];
}

/**
 * Read-only loads for the architecture report: every file and symbol node with
 * only the columns the report needs, and the edges of `ARCHITECTURE_EDGE_TYPES`.
 * JSON fields are extracted in SQL so a large graph is not parsed row by row in JS.
 */
export function createGraphReportOps(native: NativeDatabase) {
  return {
    loadArchitectureGraph(): ArchitectureGraph {
      const files = native
        .prepare(
          `SELECT id, label AS path, coalesce(json_extract(metadata, '$.language'), '') AS language
             FROM graph_nodes WHERE type = 'file' ORDER BY label, id`,
        )
        .all() as ArchitectureGraphFile[];
      const symbols = native
        .prepare(
          `SELECT id, label,
                  coalesce(json_extract(metadata, '$.filePath'), '') AS filePath,
                  coalesce(json_extract(metadata, '$.symbolType'), '') AS kind
             FROM graph_nodes WHERE type = 'symbol' ORDER BY filePath, label, id`,
        )
        .all() as ArchitectureGraphSymbol[];
      const types = ARCHITECTURE_EDGE_TYPES;
      const edges = native
        .prepare(
          `SELECT from_node_id AS "from", to_node_id AS "to", type FROM graph_edges
            WHERE type IN (${types.map(() => "?").join(",")}) ORDER BY id`,
        )
        .all(...types) as ArchitectureGraphEdge[];
      return { files, symbols, edges };
    },

    /** Start line of each symbol's indexed chunk, for the few symbols a report lists. */
    symbolStartLines(ids: string[]): Map<string, number> {
      const lines = new Map<string, number>();
      for (let index = 0; index < ids.length; index += 500) {
        const batch = ids.slice(index, index + 500);
        const rows = native
          .prepare(
            `SELECT graph_nodes.id AS id,
                    coalesce(json_extract(chunks.metadata, '$.symbolStartLine'),
                             json_extract(chunks.metadata, '$.startLine')) AS line
               FROM graph_nodes JOIN chunks ON chunks.id = graph_nodes.ref_id
              WHERE graph_nodes.id IN (${batch.map(() => "?").join(",")})`,
          )
          .all(...batch) as Array<{ id: string; line: unknown }>;
        for (const row of rows) if (typeof row.line === "number") lines.set(row.id, row.line);
      }
      return lines;
    },
  };
}
