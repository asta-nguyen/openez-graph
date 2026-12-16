// Snapshot of benchmarks/README.md in the repo; update both together.
// Used by the /benchmark page and the "How it compares" block on the home page.

export type Tool = "openez" | "codegraph" | "graphify";

export const tools: { id: Tool; name: string }[] = [
  { id: "openez", name: "OpenEZ" },
  { id: "codegraph", name: "CodeGraph" },
  { id: "graphify", name: "Graphify" },
];

export type Repo = { id: string; name: string; lang: string; size: string };

export const repos: Repo[] = [
  { id: "excalidraw", name: "excalidraw", lang: "TypeScript", size: "17 functions, 1,426 calls" },
  { id: "fastapi", name: "fastapi", lang: "Python", size: "12 functions, 128 calls" },
  { id: "zed", name: "zed", lang: "Rust, 1.7M lines", size: "15 functions, 214 calls" },
  { id: "prometheus", name: "prometheus", lang: "Go, 430k lines", size: "15 functions, 398 calls" },
];

/** [recall, caller precision, line precision] per repo, in the order of `repos`. */
export type CallerScores = [number, number, number];

export const callers: Record<Tool, CallerScores[]> = {
  openez: [
    [0.994, 0.996, 0.983],
    [1, 1, 1],
    [0.995, 1, 1],
    [0.985, 1, 1],
  ],
  codegraph: [
    [0.999, 0.67, 0.757],
    [1, 0.741, 0.81],
    [0.995, 0.984, 0.986],
    [1, 1, 1],
  ],
  graphify: [
    [0.59, 0.984, 0.986],
    [0.961, 0.978, 0.97],
    [0.762, 1, 1],
    [0.734, 1, 1],
  ],
};

/** Full index (s), update after changing one file (s), index on disk (MB) per repo. */
export type SpeedScores = { index: number; update: number; size: number };

export const speed: Record<Tool, SpeedScores[]> = {
  openez: [
    { index: 3.5, update: 0.3, size: 64 },
    { index: 4.4, update: 0.8, size: 86 },
    { index: 29, update: 1.7, size: 627 },
    { index: 6.8, update: 0.4, size: 127 },
  ],
  codegraph: [
    { index: 8.2, update: 1.8, size: 71 },
    { index: 5.7, update: 2.1, size: 36 },
    { index: 90, update: 8.2, size: 546 },
    { index: 13, update: 4.8, size: 117 },
  ],
  graphify: [
    { index: 22, update: 8.5, size: 16 },
    { index: 15, update: 11, size: 37 },
    { index: 105, update: 66, size: 343 },
    { index: 20, update: 16, size: 98 },
  ],
};

/** Concept questions (plain words, no file or symbol names): Recall@5, MRR, tokens per answer. */
export type ConceptRow = {
  tool: string;
  series: Tool;
  recall: number;
  mrr: number;
  tokens: number;
};

export const concept: { repo: string; questions: number; rows: ConceptRow[] }[] = [
  {
    repo: "excalidraw",
    questions: 12,
    rows: [
      { tool: "OpenEZ", series: "openez", recall: 0.67, mrr: 0.46, tokens: 3806 },
      { tool: "CodeGraph context", series: "codegraph", recall: 0.33, mrr: 0.13, tokens: 1110 },
      { tool: "CodeGraph explore", series: "codegraph", recall: 0.42, mrr: 0.26, tokens: 6267 },
      { tool: "Graphify", series: "graphify", recall: 0.33, mrr: 0.25, tokens: 1741 },
    ],
  },
  {
    repo: "fastapi",
    questions: 12,
    rows: [
      { tool: "OpenEZ", series: "openez", recall: 0.75, mrr: 0.56, tokens: 2497 },
      { tool: "CodeGraph context", series: "codegraph", recall: 0.58, mrr: 0.39, tokens: 1626 },
      { tool: "CodeGraph explore", series: "codegraph", recall: 0.5, mrr: 0.45, tokens: 5489 },
      { tool: "Graphify", series: "graphify", recall: 0.58, mrr: 0.4, tokens: 1481 },
    ],
  },
];

export const worse = [
  "The index is the largest on three of the four repos: 86 MB on fastapi against 36 MB for CodeGraph and 37 MB for Graphify, and 627 MB on zed.",
  "Answers cost more tokens than CodeGraph's context or Graphify, because OpenEZ returns line-numbered source an agent can use without opening the file.",
  "CodeGraph finds every call on prometheus. OpenEZ misses 6 calls made inside function literals in a package-level var initializer.",
  "OpenEZ prints one line per calling function, the first call in it. CodeGraph and Graphify print every call line, so line precision covers fewer OpenEZ lines.",
];

export const caveats = [
  "Truth for excalidraw comes from the TypeScript language service and for fastapi from jedi. For zed and prometheus it is syntactic: 15 names defined once in the repository and every call to them, which favours tools that resolve calls by name.",
  "OpenEZ's authors picked the symbols and wrote the questions. The repos are public, so nothing is held out.",
  "Suites are small: one concept question moves a score by about 0.08.",
  "No embeddings for OpenEZ, and Graphify ran with --code-only, which makes no LLM calls. Graphify's LLM pass, clustering and reports were not measured.",
  "Timings are from one Linux machine. Graphify timings are one run; CodeGraph and Graphify query times include starting their CLI.",
];

export const percent = (value: number) =>
  value === 1 ? "100%" : `${(value * 100).toFixed(1).replace(/\.0$/, "")}%`;
export const seconds = (value: number) => `${value} s`;
export const megabytes = (value: number) => `${value} MB`;
export const score = (value: number) => (value === 1 ? "1.00" : value.toFixed(2).replace(/^0/, ""));
