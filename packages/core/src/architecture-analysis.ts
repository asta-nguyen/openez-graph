/**
 * Architecture analysis over the indexed graph: file clusters (Louvain community
 * detection on the file-level import and call graph, named by directory), the most
 * connected symbols, bridge symbols (sampled betweenness), hub files, entry points
 * and the heaviest dependencies between clusters.
 *
 * Pure and deterministic: the same graph always gives the same analysis. The
 * caller loads the graph and bounds the output (see architecture-report.ts).
 */

export interface AnalysisFile {
  id: string;
  path: string;
  language: string;
}

export interface AnalysisSymbol {
  id: string;
  label: string;
  filePath: string;
  kind: string;
}

export interface AnalysisEdge {
  from: string;
  to: string;
  type: string;
}

export interface AnalysisInput {
  files: AnalysisFile[];
  symbols: AnalysisSymbol[];
  edges: AnalysisEdge[];
}

export interface ClusterAnalysis {
  id: string;
  name: string;
  /** Non-test files. */
  files: number;
  /** Test files that link to this cluster more than to any other. */
  testFiles: number;
  symbols: number;
  /** Share of the cluster's weighted edge ends that stay inside it (0-1). */
  cohesion: number;
  directories: Array<{ path: string; files: number }>;
  hubFile?: string;
  /** Labels of the cluster's most connected non-test symbols, best first. */
  keySymbols: string[];
}

export interface SymbolRank {
  id: string;
  label: string;
  path: string;
  kind: string;
  fanIn: number;
  fanOut: number;
  /** Sampled betweenness relative to the highest in the repository (0-1). */
  bridge: number;
  cluster?: string;
}

export interface FileRank {
  path: string;
  /** Other files with an import or call into this file. */
  importedBy: number;
  /** Other files this file imports or calls into. */
  dependsOn: number;
  cluster?: string;
}

export interface EntryPoint {
  path: string;
  /** Files reachable from this file over imports and calls. */
  reach: number;
  reason: "no importers" | "entry name" | "defines main";
  cluster?: string;
}

export interface ClusterDependency {
  from: string;
  to: string;
  imports: number;
  calls: number;
}

export interface ArchitectureAnalysis {
  summary: {
    files: number;
    codeFiles: number;
    testFiles: number;
    symbols: number;
    edges: { imports: number; calls: number; extends: number; implements: number };
    languages: Array<{ language: string; files: number }>;
    clusters: number;
  };
  /** Largest first. */
  clusters: ClusterAnalysis[];
  /** Non-test code files with no import or call edge to another non-test file. */
  unclustered: { files: number; directories: Array<{ path: string; files: number }> };
  /** Non-test symbols by fan-in plus fan-out, best first. */
  centralSymbols: SymbolRank[];
  /** Non-test symbols by sampled betweenness, best first. */
  bridgeSymbols: SymbolRank[];
  /** Non-test files by importedBy, best first. */
  hubFiles: FileRank[];
  /** Best first. */
  entryPoints: EntryPoint[];
  /** Heaviest first. */
  dependencies: ClusterDependency[];
}

const TEST_PATH =
  /(^|\/)(__tests__|tests?|spec|__mocks__|testdata|fixtures)\/|\.(test|spec)\.[^/]+$|(^|\/)test_[^/]+\.py$|_test\.(go|py)$|Tests?\.(cs|java|kt)$/;

export function isTestFilePath(filePath: string): boolean {
  return TEST_PATH.test(filePath);
}

/** File names that usually start a program. `index` is left out: it is mostly a barrel. */
const ENTRY_NAME =
  /(^|\/)(main|cli|server|app|__main__|manage|program|wsgi|asgi)\.[^/.]+$|(^|\/)(bin|cmd)\/[^/]+$/i;
const NOT_ENTRY = /\.config\.[^/]+$|\.d\.ts$|(^|\/)(scripts?|benchmarks?|examples?|docs?)\//i;

const SYMBOL_EDGE_TYPES = new Set(["calls", "extends", "implements"]);
const MAX_BETWEENNESS_SOURCES = 64;
/** Rough cap on BFS steps spent on betweenness, so a huge graph stays fast. */
const BETWEENNESS_WORK = 40_000_000;
/** Each candidate costs one walk over the file graph. */
const MAX_ENTRY_CANDIDATES = 100;
/** Ranked lists keep this many entries; a report shows far fewer. */
const MAX_RANKED = 100;

function dirname(filePath: string): string {
  const slash = filePath.lastIndexOf("/");
  return slash <= 0 ? "." : filePath.slice(0, slash);
}

function topCounts(values: string[], limit: number): Array<{ path: string; files: number }> {
  const counts = new Map<string, number>();
  for (const value of values) counts.set(value, (counts.get(value) ?? 0) + 1);
  return [...counts]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, limit)
    .map(([path, files]) => ({ path, files }));
}

/**
 * A cluster is named for the deepest directory that holds more than half of its
 * files (subdirectories included). When none does, it is named for its three
 * largest directories.
 */
function clusterName(paths: string[]): string {
  const dirs = paths.map(dirname);
  const counts = new Map<string, number>();
  for (const dir of dirs) {
    if (dir === ".") continue;
    const parts = dir.split("/");
    for (let depth = 1; depth <= parts.length; depth++) {
      const prefix = parts.slice(0, depth).join("/");
      counts.set(prefix, (counts.get(prefix) ?? 0) + 1);
    }
  }
  let best: { prefix: string; depth: number; count: number } | undefined;
  for (const [prefix, count] of counts) {
    if (count * 2 <= dirs.length) continue;
    const depth = prefix.split("/").length;
    if (
      !best ||
      depth > best.depth ||
      (depth === best.depth &&
        (count > best.count || (count === best.count && prefix < best.prefix)))
    ) {
      best = { prefix, depth, count };
    }
  }
  if (best) return best.prefix;
  const top = topCounts(dirs, 3).map((entry) => entry.path);
  return top.length === 1 ? top[0]! : `mixed: ${top.join(", ")}`;
}

/**
 * Louvain modularity clustering of an undirected weighted graph.
 * `adjacency[i]` maps neighbour -> weight and must be symmetric with no self entry.
 * Returns a community index per node, numbered from 0. Deterministic: nodes are
 * visited in index order and ties keep the current community.
 */
export function louvainCommunities(adjacency: Array<Map<number, number>>): number[] {
  const nodeCount = adjacency.length;
  let membership = Array.from({ length: nodeCount }, (_, index) => index);
  let adj = adjacency;
  let selfWeight = new Float64Array(nodeCount);

  for (let level = 0; level < 20; level++) {
    const n = adj.length;
    const degree = new Float64Array(n);
    let total = 0;
    for (let i = 0; i < n; i++) {
      let sum = 2 * selfWeight[i]!;
      for (const weight of adj[i]!.values()) sum += weight;
      degree[i] = sum;
      total += sum;
    }
    if (total === 0) break;

    const community = Int32Array.from({ length: n }, (_, index) => index);
    const communityTotal = Float64Array.from(degree);
    let movedAny = false;
    for (let pass = 0; pass < 50; pass++) {
      let moved = false;
      for (let i = 0; i < n; i++) {
        const current = community[i]!;
        const ki = degree[i]!;
        const toCommunity = new Map<number, number>();
        for (const [j, weight] of adj[i]!) {
          const c = community[j]!;
          toCommunity.set(c, (toCommunity.get(c) ?? 0) + weight);
        }
        communityTotal[current] = communityTotal[current]! - ki;
        let best = current;
        let bestGain = (toCommunity.get(current) ?? 0) - (communityTotal[current]! * ki) / total;
        for (const [c, weight] of toCommunity) {
          const gain = weight - (communityTotal[c]! * ki) / total;
          if (gain > bestGain + 1e-12) {
            best = c;
            bestGain = gain;
          }
        }
        communityTotal[best] = communityTotal[best]! + ki;
        if (best !== current) {
          community[i] = best;
          moved = true;
          movedAny = true;
        }
      }
      if (!moved) break;
    }
    if (!movedAny) break;

    // Renumber communities in order of first appearance and fold them into nodes.
    const renumber = new Map<number, number>();
    for (let i = 0; i < n; i++) {
      if (!renumber.has(community[i]!)) renumber.set(community[i]!, renumber.size);
    }
    const assign = Array.from({ length: n }, (_, i) => renumber.get(community[i]!)!);
    membership = membership.map((node) => assign[node]!);
    const next: Array<Map<number, number>> = Array.from({ length: renumber.size }, () => new Map());
    const nextSelf = new Float64Array(renumber.size);
    for (let i = 0; i < n; i++) {
      const ci = assign[i]!;
      nextSelf[ci] = nextSelf[ci]! + selfWeight[i]!;
      for (const [j, weight] of adj[i]!) {
        const cj = assign[j]!;
        if (ci === cj) {
          if (i < j) nextSelf[ci] = nextSelf[ci]! + weight;
        } else {
          next[ci]!.set(cj, (next[ci]!.get(cj) ?? 0) + weight);
        }
      }
    }
    if (next.length === n) break;
    adj = next;
    selfWeight = nextSelf;
  }
  return membership;
}

/** Compressed adjacency lists for BFS. */
function toCsr(lists: Array<Set<number>>): { offsets: Int32Array; targets: Int32Array } {
  const offsets = new Int32Array(lists.length + 1);
  for (let i = 0; i < lists.length; i++) offsets[i + 1] = offsets[i]! + lists[i]!.size;
  const targets = new Int32Array(offsets[lists.length]!);
  for (let i = 0; i < lists.length; i++) {
    let at = offsets[i]!;
    for (const target of [...lists[i]!].sort((a, b) => a - b)) targets[at++] = target;
  }
  return { offsets, targets };
}

/** Brandes betweenness on a directed graph from evenly spaced sample sources. */
export function sampledBetweenness(
  outLists: Array<Set<number>>,
  sampleSize: number,
  inLists?: Array<Set<number>>,
): Float64Array {
  const n = outLists.length;
  const scores = new Float64Array(n);
  if (!inLists) {
    inLists = Array.from({ length: n }, () => new Set<number>());
    for (let v = 0; v < n; v++) for (const w of outLists[v]!) inLists[w]!.add(v);
  }
  const out = toCsr(outLists);
  const into = toCsr(inLists);
  const sources: number[] = [];
  for (let v = 0; v < n; v++) if (outLists[v]!.size > 0) sources.push(v);
  if (sources.length === 0) return scores;
  const count = Math.min(sampleSize, sources.length);
  const picked = Array.from(
    { length: count },
    (_, index) => sources[Math.floor((index * sources.length) / count)]!,
  );

  const sigma = new Float64Array(n);
  const dist = new Int32Array(n);
  const delta = new Float64Array(n);
  const order = new Int32Array(n);
  for (const source of picked) {
    sigma.fill(0);
    dist.fill(-1);
    delta.fill(0);
    sigma[source] = 1;
    dist[source] = 0;
    order[0] = source;
    let head = 0;
    let tail = 1;
    while (head < tail) {
      const v = order[head++]!;
      for (let e = out.offsets[v]!; e < out.offsets[v + 1]!; e++) {
        const w = out.targets[e]!;
        if (dist[w]! < 0) {
          dist[w] = dist[v]! + 1;
          order[tail++] = w;
        }
        if (dist[w] === dist[v]! + 1) sigma[w] = sigma[w]! + sigma[v]!;
      }
    }
    for (let k = tail - 1; k > 0; k--) {
      const w = order[k]!;
      for (let e = into.offsets[w]!; e < into.offsets[w + 1]!; e++) {
        const v = into.targets[e]!;
        if (dist[v] === dist[w]! - 1) {
          delta[v] = delta[v]! + (sigma[v]! / sigma[w]!) * (1 + delta[w]!);
        }
      }
      scores[w] = scores[w]! + delta[w]!;
    }
  }
  return scores;
}

function round(value: number, digits = 2): number {
  const scale = 10 ** digits;
  return Math.round(value * scale) / scale;
}

export function analyzeArchitecture(input: AnalysisInput): ArchitectureAnalysis {
  const files = input.files;
  const fileIndexById = new Map<string, number>();
  const fileIndexByPath = new Map<string, number>();
  files.forEach((file, index) => {
    fileIndexById.set(file.id, index);
    if (!fileIndexByPath.has(file.path)) fileIndexByPath.set(file.path, index);
  });

  const symbols = input.symbols.filter((symbol) => fileIndexByPath.has(symbol.filePath));
  const symbolIndexById = new Map<string, number>();
  symbols.forEach((symbol, index) => symbolIndexById.set(symbol.id, index));
  const symbolFile = symbols.map((symbol) => fileIndexByPath.get(symbol.filePath)!);
  const symbolCountByFile = new Int32Array(files.length);
  for (const file of symbolFile) symbolCountByFile[file] = symbolCountByFile[file]! + 1;

  const fileOf = (id: string): number | undefined => {
    const fileIndex = fileIndexById.get(id);
    if (fileIndex !== undefined) return fileIndex;
    const symbolIndex = symbolIndexById.get(id);
    return symbolIndex === undefined ? undefined : symbolFile[symbolIndex];
  };

  // ── Edges: file level (imports + cross-file calls) and symbol level ──
  // Test files stay out of the structure (clusters, ranks, hubs): they would glue
  // the modules they test together. Each test file is attached to the cluster it
  // links to most, and only counted there.
  const isTest = files.map((file) => isTestFilePath(file.path));
  const edgeCounts = { imports: 0, calls: 0, extends: 0, implements: 0 };
  const fileLinks = new Map<number, { from: number; to: number; imports: number; calls: number }>();
  const testLinks = new Map<number, Map<number, number>>();
  const symbolOut: Array<Set<number>> = symbols.map(() => new Set());
  const symbolIn: Array<Set<number>> = symbols.map(() => new Set());
  const fileCount = files.length;
  for (const edge of input.edges) {
    if (edge.type in edgeCounts) edgeCounts[edge.type as keyof typeof edgeCounts]++;
    if (SYMBOL_EDGE_TYPES.has(edge.type)) {
      const from = symbolIndexById.get(edge.from);
      const to = symbolIndexById.get(edge.to);
      if (
        from !== undefined &&
        to !== undefined &&
        from !== to &&
        !isTest[symbolFile[from]!] &&
        !isTest[symbolFile[to]!]
      ) {
        symbolOut[from]!.add(to);
        symbolIn[to]!.add(from);
      }
    }
    if (edge.type !== "imports" && edge.type !== "calls") continue;
    const fromFile = fileOf(edge.from);
    const toFile = fileOf(edge.to);
    if (fromFile === undefined || toFile === undefined || fromFile === toFile) continue;
    if (isTest[fromFile] || isTest[toFile]) {
      const testFile = isTest[fromFile] ? fromFile : toFile;
      const other = testFile === fromFile ? toFile : fromFile;
      if (isTest[other]) continue;
      const targets = testLinks.get(testFile) ?? new Map<number, number>();
      targets.set(other, (targets.get(other) ?? 0) + 1);
      testLinks.set(testFile, targets);
      continue;
    }
    const key = fromFile * fileCount + toFile;
    const link = fileLinks.get(key) ?? { from: fromFile, to: toFile, imports: 0, calls: 0 };
    if (edge.type === "imports") link.imports++;
    else link.calls++;
    fileLinks.set(key, link);
  }

  const fileOut: Array<Set<number>> = files.map(() => new Set());
  const fileIn: Array<Set<number>> = files.map(() => new Set());
  for (const link of fileLinks.values()) {
    fileOut[link.from]!.add(link.to);
    fileIn[link.to]!.add(link.from);
  }

  const isCode = files.map(
    (_, index) =>
      symbolCountByFile[index]! > 0 ||
      fileOut[index]!.size > 0 ||
      fileIn[index]!.size > 0 ||
      testLinks.has(index),
  );

  // ── Clusters: Louvain over linked non-test files ──
  const linked: number[] = [];
  const unlinked: number[] = [];
  files.forEach((_, index) => {
    if (!isCode[index] || isTest[index]) return;
    if (fileOut[index]!.size > 0 || fileIn[index]!.size > 0) linked.push(index);
    else unlinked.push(index);
  });
  const localIndex = new Map(linked.map((file, index) => [file, index]));
  const undirected: Array<Map<number, number>> = linked.map(() => new Map());
  for (const link of fileLinks.values()) {
    const a = localIndex.get(link.from)!;
    const b = localIndex.get(link.to)!;
    // An import counts once; many calls between two files count more, but not linearly.
    const weight = (link.imports > 0 ? 1 : 0) + (link.calls > 0 ? 1 + Math.log2(link.calls) : 0);
    undirected[a]!.set(b, (undirected[a]!.get(b) ?? 0) + weight);
    undirected[b]!.set(a, (undirected[b]!.get(a) ?? 0) + weight);
  }
  const membership = louvainCommunities(undirected);

  const groups = new Map<number, number[]>();
  membership.forEach((community, index) => {
    const list = groups.get(community) ?? [];
    list.push(linked[index]!);
    groups.set(community, list);
  });
  const groupList = [...groups.values()]
    .map((members) => ({ members, name: clusterName(members.map((file) => files[file]!.path)) }))
    .sort((a, b) => b.members.length - a.members.length || a.name.localeCompare(b.name));
  const clusterOfFile = new Map<number, string>();
  groupList.forEach((group, index) => {
    for (const file of group.members) clusterOfFile.set(file, `C${index + 1}`);
  });
  const testsByCluster = new Map<string, number>();
  for (const [, targets] of testLinks) {
    const weights = new Map<string, number>();
    for (const [file, weight] of targets) {
      const cluster = clusterOfFile.get(file);
      if (cluster) weights.set(cluster, (weights.get(cluster) ?? 0) + weight);
    }
    const best = [...weights].sort(
      (a, b) => b[1] - a[1] || a[0].localeCompare(b[0], undefined, { numeric: true }),
    )[0];
    if (best) testsByCluster.set(best[0], (testsByCluster.get(best[0]) ?? 0) + 1);
  }

  // ── Symbol ranks ──
  const nodeCount = symbols.length;
  let work = nodeCount;
  for (const set of symbolOut) work += set.size;
  const sample = Math.max(
    1,
    Math.min(MAX_BETWEENNESS_SOURCES, Math.floor(BETWEENNESS_WORK / Math.max(1, 2 * work))),
  );
  const betweenness = sampledBetweenness(symbolOut, sample, symbolIn);
  let maxBetweenness = 0;
  for (let index = 0; index < nodeCount; index++) {
    if (!isTest[symbolFile[index]!] && betweenness[index]! > maxBetweenness)
      maxBetweenness = betweenness[index]!;
  }
  const symbolRank = (index: number): SymbolRank => {
    const symbol = symbols[index]!;
    const cluster = clusterOfFile.get(symbolFile[index]!);
    return {
      id: symbol.id,
      label: symbol.label,
      path: symbol.filePath,
      kind: symbol.kind,
      fanIn: symbolIn[index]!.size,
      fanOut: symbolOut[index]!.size,
      bridge: maxBetweenness > 0 ? round(betweenness[index]! / maxBetweenness) : 0,
      ...(cluster ? { cluster } : {}),
    };
  };
  const candidates: number[] = [];
  for (let index = 0; index < nodeCount; index++) {
    if (isTest[symbolFile[index]!]) continue;
    if (symbolIn[index]!.size + symbolOut[index]!.size > 0) candidates.push(index);
  }
  const byLabel = (a: number, b: number) =>
    symbols[a]!.label.localeCompare(symbols[b]!.label) ||
    symbols[a]!.filePath.localeCompare(symbols[b]!.filePath);
  const byDegree = [...candidates].sort(
    (a, b) =>
      symbolIn[b]!.size + symbolOut[b]!.size - (symbolIn[a]!.size + symbolOut[a]!.size) ||
      symbolIn[b]!.size - symbolIn[a]!.size ||
      byLabel(a, b),
  );
  const byBetweenness = candidates
    .filter((index) => betweenness[index]! > 0)
    .sort((a, b) => betweenness[b]! - betweenness[a]! || byLabel(a, b));

  // ── Clusters' details ──
  const degreeOfSymbol = (index: number) => symbolIn[index]!.size + symbolOut[index]!.size;
  const symbolsByFile = new Map<number, number[]>();
  for (const index of byDegree) {
    const list = symbolsByFile.get(symbolFile[index]!) ?? [];
    list.push(index);
    symbolsByFile.set(symbolFile[index]!, list);
  }
  const clusters: ClusterAnalysis[] = groupList.map((group, index) => {
    const id = `C${index + 1}`;
    const memberSet = new Set(group.members);
    let inside = 0;
    let all = 0;
    for (const file of group.members) {
      const local = localIndex.get(file)!;
      for (const [neighbour, weight] of undirected[local]!) {
        all += weight;
        if (memberSet.has(linked[neighbour]!)) inside += weight;
      }
    }
    const keySymbols = [
      ...new Set(
        group.members
          .flatMap((file) => symbolsByFile.get(file) ?? [])
          .sort((a, b) => degreeOfSymbol(b) - degreeOfSymbol(a) || byLabel(a, b))
          .map((symbol) => symbols[symbol]!.label),
      ),
    ].slice(0, 3);
    const hub = group.members
      .filter((file) => !isTest[file])
      .sort(
        (a, b) => fileIn[b]!.size - fileIn[a]!.size || files[a]!.path.localeCompare(files[b]!.path),
      )[0];
    return {
      id,
      name: group.name,
      files: group.members.length,
      testFiles: testsByCluster.get(id) ?? 0,
      symbols: group.members.reduce((sum, file) => sum + symbolCountByFile[file]!, 0),
      cohesion: all > 0 ? round(inside / all) : 1,
      directories: topCounts(
        group.members.map((file) => dirname(files[file]!.path)),
        3,
      ),
      ...(hub !== undefined && fileIn[hub]!.size > 0 ? { hubFile: files[hub]!.path } : {}),
      keySymbols,
    };
  });

  // ── Hub files ──
  const hubFiles: FileRank[] = files
    .map((_, index) => index)
    .filter((index) => isCode[index] && !isTest[index] && fileIn[index]!.size > 0)
    .sort(
      (a, b) => fileIn[b]!.size - fileIn[a]!.size || files[a]!.path.localeCompare(files[b]!.path),
    )
    .map((index) => {
      const cluster = clusterOfFile.get(index);
      return {
        path: files[index]!.path,
        importedBy: fileIn[index]!.size,
        dependsOn: fileOut[index]!.size,
        ...(cluster ? { cluster } : {}),
      };
    });

  // ── Entry points ──
  const definesMain = new Set<number>();
  symbols.forEach((symbol, index) => {
    if (/^(main|Main)$|(\.|::)(main|Main)$/.test(symbol.label)) definesMain.add(symbolFile[index]!);
  });
  const entryCandidates = files
    .map((_, index) => index)
    .filter((index) => {
      if (!isCode[index] || isTest[index]) return false;
      const filePath = files[index]!.path;
      if (NOT_ENTRY.test(filePath)) return false;
      if (definesMain.has(index)) return true;
      // A file that others import is a module, even when it is named like an entry point.
      if (fileIn[index]!.size > 0) return false;
      return ENTRY_NAME.test(filePath) || fileOut[index]!.size > 0;
    })
    .sort((a, b) => fileOut[b]!.size - fileOut[a]!.size || a - b)
    .slice(0, MAX_ENTRY_CANDIDATES);
  const reachOf = (start: number): number => {
    const seen = new Uint8Array(files.length);
    seen[start] = 1;
    const queue = [start];
    for (let head = 0; head < queue.length; head++) {
      for (const next of fileOut[queue[head]!]!) {
        if (!seen[next]) {
          seen[next] = 1;
          queue.push(next);
        }
      }
    }
    return queue.length - 1;
  };
  const entryPoints: EntryPoint[] = entryCandidates
    .map((index) => {
      const filePath = files[index]!.path;
      const reason: EntryPoint["reason"] = definesMain.has(index)
        ? "defines main"
        : ENTRY_NAME.test(filePath)
          ? "entry name"
          : "no importers";
      const cluster = clusterOfFile.get(index);
      return { path: filePath, reach: reachOf(index), reason, ...(cluster ? { cluster } : {}) };
    })
    .sort((a, b) => b.reach - a.reach || a.path.localeCompare(b.path));

  // ── Dependencies between clusters ──
  const dependencyMap = new Map<string, ClusterDependency>();
  for (const link of fileLinks.values()) {
    const from = clusterOfFile.get(link.from);
    const to = clusterOfFile.get(link.to);
    if (!from || !to || from === to) continue;
    const key = `${from}>${to}`;
    const entry = dependencyMap.get(key) ?? { from, to, imports: 0, calls: 0 };
    entry.imports += link.imports;
    entry.calls += link.calls;
    dependencyMap.set(key, entry);
  }
  const dependencies = [...dependencyMap.values()].sort(
    (a, b) =>
      b.imports + b.calls - (a.imports + a.calls) ||
      a.from.localeCompare(b.from, undefined, { numeric: true }) ||
      a.to.localeCompare(b.to, undefined, { numeric: true }),
  );

  const codeFiles = files.filter((_, index) => isCode[index]);
  return {
    summary: {
      files: files.length,
      codeFiles: codeFiles.length,
      testFiles: codeFiles.filter((file) => isTestFilePath(file.path)).length,
      symbols: symbols.length,
      edges: edgeCounts,
      languages: topCounts(
        codeFiles.map((file) => file.language || "unknown"),
        6,
      ).map(({ path, files: count }) => ({ language: path, files: count })),
      clusters: clusters.length,
    },
    clusters,
    unclustered: {
      files: unlinked.length,
      directories: topCounts(
        unlinked.map((file) => dirname(files[file]!.path)),
        3,
      ),
    },
    centralSymbols: byDegree.slice(0, MAX_RANKED).map(symbolRank),
    bridgeSymbols: byBetweenness.slice(0, MAX_RANKED).map(symbolRank),
    hubFiles: hubFiles.slice(0, MAX_RANKED),
    entryPoints: entryPoints.slice(0, MAX_RANKED),
    dependencies: dependencies.slice(0, MAX_RANKED),
  };
}
