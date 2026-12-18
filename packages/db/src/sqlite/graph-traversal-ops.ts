import type { NativeDatabase } from "./shared-types";
import { safeParseJson } from "./utils";
import { type GraphStmts } from "./graph-ops-shared";

/** Graph traversal only. Graph lifecycle and construction live in the indexer. */
/** Split `path#label` or `path:label` (path must end in a file extension,
 *  `.c++` and `.h++` included) into its parts; other references come back
 *  without a path. `separator` tells `path:42` (a line) from `path#42`. */
export function splitGraphReference(reference: string): {
  path?: string;
  label: string;
  separator?: "#" | ":";
} {
  const hash = reference.lastIndexOf("#");
  if (hash > 0 && hash < reference.length - 1) {
    return { path: reference.slice(0, hash), label: reference.slice(hash + 1), separator: "#" };
  }
  const match = /^([^:]+\.[A-Za-z0-9+]+):([^:].*)$/.exec(reference);
  if (match) return { path: match[1], label: match[2]!, separator: ":" };
  return { label: reference };
}

export function createGraphTraversalOps(native: NativeDatabase, _stmts: GraphStmts) {
  function parseNode(node: Record<string, unknown>): Record<string, unknown> {
    return { ...node, metadata: safeParseJson(String(node.metadata ?? ""), {}) };
  }

  function loadNodes(ids: string[]): Array<Record<string, unknown>> {
    const nodes: Array<Record<string, unknown>> = [];
    for (let index = 0; index < ids.length; index += 500) {
      const batch = ids.slice(index, index + 500);
      nodes.push(
        ...(native
          .prepare(`SELECT * FROM graph_nodes WHERE id IN (${batch.map(() => "?").join(",")})`)
          .all(...batch) as Array<Record<string, unknown>>),
      );
    }
    const order = new Map(ids.map((id, index) => [id, index]));
    return nodes.sort((a, b) => order.get(String(a.id))! - order.get(String(b.id))!);
  }

  // Escape GLOB metacharacters so a name is matched literally.
  function globLiteral(value: string): string {
    return value.replace(/[*?[]/g, (char) => `[${char}]`);
  }

  // Label spellings that name the same member: `Type.member` and `Type::member`.
  function labelForms(label: string): string[] {
    return [...new Set([label, label.replaceAll("::", "."), label.replaceAll(".", "::")])];
  }

  const SYMBOL_ORDER = `ORDER BY json_extract(metadata, '$.filePath'), label, id`;

  /** Symbols whose label is `label` in `.`/`::` form, or, for a bare name, a member named
   *  `label` (`Validate` -> `OrderService::Validate`, `OrderService.Validate`). */
  function findSymbolsByName(label: string, filePath: string | undefined, limit: number) {
    const fileFilter = filePath ? ` AND json_extract(metadata, '$.filePath') = ?` : "";
    const fileArgs = filePath ? [filePath] : [];
    const forms = labelForms(label);
    const exact = native
      .prepare(
        `SELECT * FROM graph_nodes WHERE type = 'symbol'
            AND label IN (${forms.map(() => "?").join(",")})${fileFilter} ${SYMBOL_ORDER} LIMIT ?`,
      )
      .all(...forms, ...fileArgs, Math.max(1, limit)) as Array<Record<string, unknown>>;
    if (exact.length > 0 || label.includes(".") || label.includes("::")) return exact;
    // Ruby method names may end in `?`, `!` or `=` (`admin?`, `save!`).
    if (!/^[A-Za-z_$][\w$]*[?!=]?$/.test(label)) return [];
    const name = globLiteral(label);
    return native
      .prepare(
        `SELECT * FROM graph_nodes WHERE type = 'symbol'
            AND (label GLOB ? OR label GLOB ?)${fileFilter} ${SYMBOL_ORDER} LIMIT ?`,
      )
      .all(`*::${name}`, `*.${name}`, ...fileArgs, Math.max(1, limit)) as Array<
      Record<string, unknown>
    >;
  }

  /** The innermost symbol in `filePath` whose indexed range contains `line`. */
  function findSymbolAtLine(filePath: string, line: number): Array<Record<string, unknown>> {
    const row = native
      .prepare(
        `SELECT graph_nodes.* FROM graph_nodes
           JOIN chunks ON chunks.id = graph_nodes.ref_id
          WHERE graph_nodes.type = 'symbol'
            AND json_extract(graph_nodes.metadata, '$.filePath') = ?
            AND coalesce(json_extract(chunks.metadata, '$.symbolStartLine'),
                         json_extract(chunks.metadata, '$.startLine')) <= ?
            AND coalesce(json_extract(chunks.metadata, '$.symbolEndLine'),
                         json_extract(chunks.metadata, '$.endLine')) >= ?
          ORDER BY coalesce(json_extract(chunks.metadata, '$.symbolEndLine'),
                            json_extract(chunks.metadata, '$.endLine'))
                 - coalesce(json_extract(chunks.metadata, '$.symbolStartLine'),
                            json_extract(chunks.metadata, '$.startLine')),
                   graph_nodes.id
          LIMIT 1`,
      )
      .get(filePath, line, line) as Record<string, unknown> | undefined;
    return row ? [row] : [];
  }

  function findSeedNodes(reference: string, limit: number): Array<Record<string, unknown>> {
    const byId = native.prepare("SELECT * FROM graph_nodes WHERE id = ?").get(reference) as
      | Record<string, unknown>
      | undefined;
    if (byId) return [byId];
    const exact = native
      .prepare(
        `SELECT * FROM graph_nodes WHERE label = ?
          ORDER BY type = 'symbol' DESC, json_extract(metadata, '$.filePath'), id LIMIT ?`,
      )
      .all(reference, Math.max(1, limit)) as Array<Record<string, unknown>>;
    // `Type.member` may be indexed in both spellings (TS `.`, tree-sitter `::`):
    // an exact hit on one must not hide the other.
    if (
      exact.length > 0 &&
      /\.|::/.test(reference) &&
      !reference.includes("#") &&
      exact.every((node) => node.type === "symbol")
    ) {
      return findSymbolsByName(reference, undefined, limit);
    }
    if (exact.length > 0) return exact;
    const { path: filePath, label, separator } = splitGraphReference(reference);
    if (!filePath) return findSymbolsByName(label, undefined, limit);
    const normalized = filePath.replace(/\\/g, "/").replace(/^\.\//, "");
    if (separator === ":" && /^\d+$/.test(label)) {
      return findSymbolAtLine(normalized, Number(label));
    }
    return findSymbolsByName(label, normalized, limit);
  }

  return {
    /**
     * Breadth-first neighbourhood of a node id or label. A label that names
     * several symbols seeds the walk from every one of them (up to `limit`).
     * Each hop reads edges per (edge type, direction) with its own `limit`,
     * so one busy edge type (e.g. `defines` or `imports`) can no longer use
     * up the room that `calls` edges in the other direction need. `edgeTypes`
     * restricts the walk to those types.
     */
    async graphNeighbors(
      labelOrId: string,
      depth: number,
      limit = 50,
      options: { edgeTypes?: string[] } = {},
    ) {
      const seedNodes = findSeedNodes(labelOrId, limit);
      if (seedNodes.length === 0) return { nodes: [], edges: [] };

      const edgeTypes = options.edgeTypes?.filter((type) => type.length > 0) ?? [];
      const typeFilter =
        edgeTypes.length > 0 ? ` AND type IN (${edgeTypes.map(() => "?").join(",")})` : "";
      const visited = new Set<string>();
      const resultNodes: Array<Record<string, unknown>> = [];
      for (const seed of seedNodes) {
        visited.add(String(seed.id));
        resultNodes.push(parseNode(seed));
      }
      const resultEdges: Array<Record<string, unknown>> = [];
      const resultEdgeIds = new Set<string>();
      let currentBatch = seedNodes.map((seed) => String(seed.id));

      for (let hop = 0; hop < Math.max(0, depth); hop++) {
        if (currentBatch.length === 0) break;
        const placeholders = currentBatch.map(() => "?").join(",");
        // One group per (direction, edge type), each capped at `limit`, then
        // merged round-robin so a caller that truncates the edge list still
        // sees every group.
        const groups = new Map<string, Array<Record<string, unknown>>>();
        for (const column of ["to_node_id", "from_node_id"] as const) {
          const rows = native
            .prepare(
              `SELECT id, from_node_id, to_node_id, type, weight, metadata, created_at FROM (
                 SELECT *, ROW_NUMBER() OVER (PARTITION BY type ORDER BY rowid) AS rn
                   FROM graph_edges
                  WHERE ${column} IN (${placeholders})${typeFilter}
               ) WHERE rn <= ? ORDER BY rn`,
            )
            .all(...currentBatch, ...edgeTypes, limit) as Array<Record<string, unknown>>;
          for (const row of rows) {
            const key = `${column}\0${String(row.type)}`;
            const group = groups.get(key);
            if (group) group.push(row);
            else groups.set(key, [row]);
          }
        }
        const groupLists = [...groups.values()];
        const longest = Math.max(0, ...groupLists.map((group) => group.length));
        const edges: Array<Record<string, unknown>> = [];
        for (let index = 0; index < longest; index++) {
          for (const group of groupLists) if (group[index]) edges.push(group[index]!);
        }

        const nextBatch: string[] = [];
        for (const edge of edges) {
          const fromId = String(edge.from_node_id);
          const toId = String(edge.to_node_id);
          for (const nodeId of [fromId, toId]) {
            if (!visited.has(nodeId)) {
              nextBatch.push(nodeId);
              visited.add(nodeId);
            }
          }
          const edgeId = String(edge.id);
          if (visited.has(fromId) && visited.has(toId) && !resultEdgeIds.has(edgeId)) {
            resultEdgeIds.add(edgeId);
            resultEdges.push(edge);
          }
        }

        for (const node of loadNodes(nextBatch)) resultNodes.push(parseNode(node));
        currentBatch = nextBatch;
      }

      return { nodes: resultNodes, edges: resultEdges };
    },

    /** Graph nodes a node id, label, or `path#label` / `path:label` / `path:line`
     *  reference names. An id match wins outright; a label match returns
     *  every node with that label (symbols first). A label in `.` or `::`
     *  form also matches the other form, a bare name with no exact label
     *  matches every member with that name, and `path:line` names the
     *  innermost symbol of that file whose range holds the line. */
    findGraphNodes(reference: string, limit = 50): Array<Record<string, unknown>> {
      return findSeedNodes(reference, limit).map(parseNode);
    },

    /**
     * Edges of one type touching any of `nodeIds`, in one direction, joined
     * with the node at the other end. `direction: "in"` returns edges that
     * point at the nodes (e.g. callers for `calls`), `"out"` edges leaving
     * them (callees). `total` is the uncapped count.
     */
    symbolEdges(
      nodeIds: string[],
      edgeType: string,
      direction: "in" | "out",
      limit = 50,
    ): {
      total: number;
      edges: Array<{ edge: Record<string, unknown>; node: Record<string, unknown> }>;
    } {
      if (nodeIds.length === 0) return { total: 0, edges: [] };
      const placeholders = nodeIds.map(() => "?").join(",");
      const [matchColumn, otherColumn] =
        direction === "in" ? ["to_node_id", "from_node_id"] : ["from_node_id", "to_node_id"];
      const countRow = native
        .prepare(
          `SELECT count(*) AS c FROM graph_edges WHERE ${matchColumn} IN (${placeholders}) AND type = ?`,
        )
        .get(...nodeIds, edgeType) as { c: number } | undefined;
      const rows = native
        .prepare(
          `SELECT e.id AS edge_id, e.from_node_id, e.to_node_id, e.type AS edge_type,
                  e.weight AS edge_weight, e.metadata AS edge_metadata,
                  n.id, n.type, n.label, n.ref_id, n.metadata
             FROM graph_edges e
             JOIN graph_nodes n ON n.id = e.${otherColumn}
            WHERE e.${matchColumn} IN (${placeholders}) AND e.type = ?
            ORDER BY n.type = 'file',
                     coalesce(json_extract(n.metadata, '$.filePath'), json_extract(n.metadata, '$.path')),
                     n.label
            LIMIT ?`,
        )
        .all(...nodeIds, edgeType, limit) as Array<Record<string, unknown>>;
      return {
        total: Number(countRow?.c ?? 0),
        edges: rows.map((row) => ({
          edge: {
            id: row.edge_id,
            from_node_id: row.from_node_id,
            to_node_id: row.to_node_id,
            type: row.edge_type,
            weight: row.edge_weight,
            metadata: safeParseJson(String(row.edge_metadata ?? ""), {}),
          },
          node: parseNode({
            id: row.id,
            type: row.type,
            label: row.label,
            ref_id: row.ref_id,
            metadata: row.metadata,
          }),
        })),
      };
    },

    clearGraphArtifacts(): void {
      native.exec("DELETE FROM graph_edges");
      native.exec("DELETE FROM graph_nodes");
    },

    replaceGraphArtifacts(input: {
      buildEpoch: number;
      nodes: Array<{
        id: string;
        type: string;
        label: string;
        refId?: string;
        metadata?: string;
      }>;
      edges: Array<{
        id: string;
        fromNodeId: string;
        toNodeId: string;
        type: string;
        weight?: number;
        metadata?: string;
      }>;
    }): boolean {
      let replaced = false;
      if (!Number.isFinite(input.buildEpoch)) {
        throw new Error("Invalid graph build epoch");
      }
      // Foreign key checks run per row and make this bulk replace about twice as slow (about
      // 230 ms of 330 ms for 20k edges). They are switched off for the transaction and the
      // whole edge table is checked once before commit instead. The pragma cannot change
      // inside a transaction, so it is set before BEGIN and restored after.
      const foreignKeysOn =
        (native.prepare("PRAGMA foreign_keys").get() as { foreign_keys: number } | undefined)
          ?.foreign_keys === 1;
      if (foreignKeysOn) native.exec("PRAGMA foreign_keys = OFF");
      try {
        return replaceInTransaction();
      } finally {
        if (foreignKeysOn) native.exec("PRAGMA foreign_keys = ON");
      }

      function replaceInTransaction(): boolean {
        native.exec("BEGIN IMMEDIATE");
        try {
          const epochRow = native
            .prepare("SELECT value FROM index_meta WHERE key = 'graph_build_epoch'")
            .get() as { value: string } | undefined;
          const currentEpoch = epochRow ? Number(epochRow.value) : -1;
          if (epochRow && !Number.isFinite(currentEpoch)) {
            throw new Error("Invalid stored graph build epoch");
          }
          if (Number.isFinite(currentEpoch) && currentEpoch > input.buildEpoch) {
            native.exec("COMMIT");
            return false;
          }

          native.exec("DELETE FROM graph_edges");
          native.exec("DELETE FROM graph_nodes");
          const now = new Date().toISOString();
          const batchSize = 500;
          for (let index = 0; index < input.nodes.length; index += batchSize) {
            const batch = input.nodes.slice(index, index + batchSize);
            const placeholders = batch.map(() => "(?, ?, ?, ?, ?, ?, ?)").join(",");
            const params: unknown[] = [];
            for (const node of batch) {
              params.push(
                node.id,
                node.type,
                node.label,
                node.refId ?? null,
                node.metadata ?? "{}",
                now,
                now,
              );
            }
            native
              .prepare(
                `INSERT INTO graph_nodes (id, type, label, ref_id, metadata, created_at, updated_at)
               VALUES ${placeholders}`,
              )
              .run(...params);
          }
          for (let index = 0; index < input.edges.length; index += batchSize) {
            const batch = input.edges.slice(index, index + batchSize);
            const placeholders = batch.map(() => "(?, ?, ?, ?, ?, ?, ?)").join(",");
            const params: unknown[] = [];
            for (const edge of batch) {
              params.push(
                edge.id,
                edge.fromNodeId,
                edge.toNodeId,
                edge.type,
                edge.weight ?? 1,
                edge.metadata ?? "{}",
                now,
              );
            }
            native
              .prepare(
                `INSERT INTO graph_edges
                 (id, from_node_id, to_node_id, type, weight, metadata, created_at)
               VALUES ${placeholders}`,
              )
              .run(...params);
          }
          if (foreignKeysOn) {
            const dangling = native.prepare("PRAGMA foreign_key_check(graph_edges)").all();
            if (dangling.length > 0) {
              throw new Error(`Graph build has ${dangling.length} edges to missing nodes`);
            }
          }
          native
            .prepare(
              "INSERT OR REPLACE INTO index_meta (key, value) VALUES ('graph_build_epoch', ?)",
            )
            .run(String(input.buildEpoch));
          replaced = true;
          native.exec("COMMIT");
          return replaced;
        } catch (error) {
          try {
            native.exec("ROLLBACK");
          } catch {}
          throw error;
        }
      }
    },
  };
}
