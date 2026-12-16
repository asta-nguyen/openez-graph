import type { Metadata } from "next";
import { ArrowRight } from "lucide-react";
import { Footer } from "../components/footer";
import { SiteHeader } from "../components/site-header";
import { REPO_URL } from "@/lib/site";

export const metadata: Metadata = {
  title: "Benchmark: OpenEZ, CodeGraph and Graphify",
  description:
    "OpenEZ, CodeGraph and Graphify measured on four public repositories: who calls a function, finding the right file, index time, and where OpenEZ does worse.",
  alternates: { canonical: "/benchmark" },
};

// Snapshot of benchmarks/README.md in the repo; update both together.
const BENCH_URL = `${REPO_URL}/blob/main/benchmarks/README.md`;

type Tool = "openez" | "codegraph" | "graphify";
const tools: { id: Tool; name: string }[] = [
  { id: "openez", name: "OpenEZ" },
  { id: "codegraph", name: "CodeGraph" },
  { id: "graphify", name: "Graphify" },
];

const repos = [
  { name: "excalidraw", lang: "TypeScript", size: "17 functions, 1,426 calls" },
  { name: "fastapi", lang: "Python", size: "12 functions, 128 calls" },
  { name: "zed", lang: "Rust, 1.7M lines", size: "15 functions, 214 calls" },
  { name: "prometheus", lang: "Go, 430k lines", size: "15 functions, 398 calls" },
];

// [recall, caller precision, line precision] per repo, in the order of `repos`.
type Triple = [number, number, number];
const callers: Record<Tool, Triple[]> = {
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

// [full index, one-file update, index size] per repo.
const speed: Record<Tool, [string, string, string][]> = {
  openez: [
    ["3.5 s", "0.3 s", "64 MB"],
    ["4.4 s", "0.8 s", "86 MB"],
    ["29 s", "1.7 s", "627 MB"],
    ["6.8 s", "0.4 s", "127 MB"],
  ],
  codegraph: [
    ["8.2 s", "1.8 s", "71 MB"],
    ["5.7 s", "2.1 s", "36 MB"],
    ["90 s", "8.2 s", "546 MB"],
    ["13 s", "4.8 s", "117 MB"],
  ],
  graphify: [
    ["22 s", "8.5 s", "16 MB"],
    ["15 s", "11 s", "37 MB"],
    ["105 s", "66 s", "343 MB"],
    ["20 s", "16 s", "98 MB"],
  ],
};

// Concept questions (plain words, no file or symbol names): Recall@5, MRR, tokens per answer.
type ConceptRow = { tool: string; score: [number, number]; tokens: string };
const concept: { repo: string; rows: ConceptRow[] }[] = [
  {
    repo: "excalidraw · 12 questions",
    rows: [
      { tool: "OpenEZ", score: [0.67, 0.46], tokens: "3,806" },
      { tool: "CodeGraph context", score: [0.33, 0.13], tokens: "1,110" },
      { tool: "CodeGraph explore", score: [0.42, 0.26], tokens: "6,267" },
      { tool: "Graphify", score: [0.33, 0.25], tokens: "1,741" },
    ],
  },
  {
    repo: "fastapi · 12 questions",
    rows: [
      { tool: "OpenEZ", score: [0.75, 0.56], tokens: "2,497" },
      { tool: "CodeGraph context", score: [0.58, 0.39], tokens: "1,626" },
      { tool: "CodeGraph explore", score: [0.5, 0.45], tokens: "5,489" },
      { tool: "Graphify", score: [0.58, 0.4], tokens: "1,481" },
    ],
  },
];

const worse = [
  "The index is the largest on three of the four repos: 86 MB on fastapi against 36 MB for CodeGraph and 37 MB for Graphify, and 627 MB on zed.",
  "Answers cost more tokens than CodeGraph's context or Graphify, because OpenEZ returns line-numbered source an agent can use without opening the file.",
  "CodeGraph finds every call on prometheus. OpenEZ misses 6 calls made inside function literals in a package-level var initializer.",
  "OpenEZ prints one line per calling function, the first call in it. CodeGraph and Graphify print every call line, so line precision covers fewer OpenEZ lines.",
];

const caveats = [
  "Truth for excalidraw comes from the TypeScript language service and for fastapi from jedi. For zed and prometheus it is syntactic: 15 names defined once in the repository and every call to them, which favours tools that resolve calls by name.",
  "OpenEZ's authors picked the symbols and wrote the questions. The repos are public, so nothing is held out.",
  "Suites are small: one concept question moves a score by about 0.08.",
  "No embeddings for OpenEZ, and Graphify ran with --code-only, which makes no LLM calls. Graphify's LLM pass, clustering and reports were not measured.",
  "Timings are from one Linux machine. Graphify timings are one run; CodeGraph and Graphify query times include starting their CLI.",
];

const fmt = (value: number) => (value === 1 ? "1.00" : value.toFixed(3).replace(/^0/, ""));
const fmt2 = (value: number) => (value === 1 ? "1.00" : value.toFixed(2).replace(/^0/, ""));

function ToolHeader() {
  return (
    <thead className="text-xs text-muted-foreground">
      <tr className="border-b">
        <th className="py-2 pr-3 font-medium">Repo</th>
        {tools.map((tool) => (
          <th key={tool.id} className="py-2 pr-3 text-right font-medium">
            {tool.name}
          </th>
        ))}
      </tr>
    </thead>
  );
}

export default function BenchmarkPage() {
  return (
    <div className="min-h-svh overflow-x-clip bg-background text-foreground dot-grid">
      <SiteHeader />

      <main className="mx-auto max-w-4xl px-6 pb-24 pt-28">
        <header className="mb-12 max-w-2xl">
          <p className="mb-3 font-mono text-xs uppercase tracking-widest text-accent-foreground">
            Benchmark · December 2026
          </p>
          <h1 className="text-balance text-4xl font-black tracking-tight sm:text-5xl">
            OpenEZ, CodeGraph and Graphify, measured
          </h1>
          <p className="mt-4 text-pretty leading-relaxed text-muted-foreground">
            Four public repositories in TypeScript, Python, Rust and Go, each pinned to a commit so
            anyone can rerun them. OpenEZ finds callers about as well as CodeGraph with fewer wrong
            ones, indexes fastest, and finds the right file for plain-language questions more often.
            It pays for that with the largest index and more tokens per answer.
          </p>
        </header>

        <section id="callers" className="mb-16">
          <h2 className="mb-2 text-2xl font-black tracking-tight">Who calls a function</h2>
          <p className="mb-8 max-w-2xl text-sm leading-relaxed text-muted-foreground">
            Each cell is recall / caller precision / line precision. Recall: share of true call
            sites found. Caller precision: share of reported callers that really call the function.
            Line precision: share of printed line numbers that are real calls. Highlighted: best
            recall for the repo.
          </p>
          <div className="overflow-x-auto">
            <table className="w-full min-w-[560px] text-left text-sm">
              <ToolHeader />
              <tbody>
                {repos.map((repo, index) => {
                  const top = Math.max(...tools.map((tool) => callers[tool.id][index]![0]));
                  return (
                    <tr key={repo.name} className="border-b last:border-0">
                      <td className="py-2.5 pr-3">
                        <span className="font-semibold">{repo.name}</span>{" "}
                        <span className="text-xs text-muted-foreground">· {repo.lang}</span>
                        <span className="block text-xs text-muted-foreground">{repo.size}</span>
                      </td>
                      {tools.map((tool) => {
                        const [recall, precision, lines] = callers[tool.id][index]!;
                        return (
                          <td key={tool.id} className="py-2.5 pr-3 text-right tabular-nums">
                            <span className={recall === top ? "font-semibold text-primary" : ""}>
                              {fmt(recall)}
                            </span>{" "}
                            / {fmt(precision)} / {fmt(lines)}
                          </td>
                        );
                      })}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </section>

        <section id="speed" className="mb-16">
          <h2 className="mb-2 text-2xl font-black tracking-tight">Index time and size</h2>
          <p className="mb-8 max-w-2xl text-sm leading-relaxed text-muted-foreground">
            Full index / update after changing one file / index on disk. OpenEZ&apos;s full index
            includes its call graph.
          </p>
          <div className="overflow-x-auto">
            <table className="w-full min-w-[560px] text-left text-sm">
              <ToolHeader />
              <tbody>
                {repos.map((repo, index) => (
                  <tr key={repo.name} className="border-b last:border-0">
                    <td className="py-2.5 pr-3 font-semibold">{repo.name}</td>
                    {tools.map((tool) => (
                      <td key={tool.id} className="py-2.5 pr-3 text-right tabular-nums">
                        {speed[tool.id][index]!.join(" / ")}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>

        <section id="concept" className="mb-16">
          <h2 className="mb-2 text-2xl font-black tracking-tight">Finding the right file</h2>
          <p className="mb-8 max-w-2xl text-sm leading-relaxed text-muted-foreground">
            Questions in plain words that avoid file and symbol names, such as how arrows are routed
            around shapes. Recall@5: an expected file is in the first five. MRR: how high the first
            one is. Tokens: size of the answer an agent reads.
          </p>
          <div className="grid gap-10 sm:grid-cols-2 sm:gap-8">
            {concept.map((group) => {
              const top = Math.max(...group.rows.map((row) => row.score[0]));
              return (
                <table key={group.repo} className="w-full text-left text-sm">
                  <caption className="mb-3 text-left text-sm font-semibold">{group.repo}</caption>
                  <thead className="text-xs text-muted-foreground">
                    <tr className="border-b">
                      <th className="py-2 pr-3 font-medium">Tool</th>
                      <th className="py-2 pr-3 text-right font-medium">R@5 / MRR</th>
                      <th className="py-2 text-right font-medium">Tokens</th>
                    </tr>
                  </thead>
                  <tbody>
                    {group.rows.map((row) => (
                      <tr key={row.tool} className="border-b last:border-0">
                        <td className="py-2.5 pr-3">{row.tool}</td>
                        <td
                          className={`py-2.5 pr-3 text-right tabular-nums ${
                            row.score[0] === top ? "font-semibold text-primary" : ""
                          }`}
                        >
                          {fmt2(row.score[0])} / {fmt2(row.score[1])}
                        </td>
                        <td className="py-2.5 text-right tabular-nums">{row.tokens}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              );
            })}
          </div>
          <p className="mt-6 text-xs leading-relaxed text-muted-foreground">
            On questions that name a symbol or ask who uses it, OpenEZ scores 1.00 / 1.00 on both
            repos. The full tables are in the benchmark README.
          </p>
        </section>

        <section id="worse" className="mb-16">
          <h2 className="mb-3 text-2xl font-black tracking-tight">Where OpenEZ does worse</h2>
          <ul className="max-w-2xl list-disc space-y-2 pl-5 text-sm leading-relaxed text-muted-foreground marker:text-primary">
            {worse.map((item) => (
              <li key={item}>{item}</li>
            ))}
          </ul>
        </section>

        <section id="limits" className="mb-16">
          <h2 className="mb-3 text-2xl font-black tracking-tight">Limits of this benchmark</h2>
          <ul className="max-w-2xl list-disc space-y-2 pl-5 text-sm leading-relaxed text-muted-foreground marker:text-primary">
            {caveats.map((caveat) => (
              <li key={caveat}>{caveat}</li>
            ))}
          </ul>
        </section>

        <p className="text-sm text-muted-foreground">
          Method, truth files and the commands to rerun it are in{" "}
          <a
            className="text-primary hover:underline"
            href={BENCH_URL}
            target="_blank"
            rel="noopener noreferrer"
          >
            benchmarks/README.md
          </a>
          . An earlier run on private codebases is in{" "}
          <a
            className="text-primary hover:underline"
            href={`${REPO_URL}/blob/main/BENCHMARK.md`}
            target="_blank"
            rel="noopener noreferrer"
          >
            BENCHMARK.md
          </a>
          .{" "}
          <a className="inline-flex items-center gap-1 text-primary hover:underline" href="/">
            Back to the overview <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
          </a>
        </p>
      </main>

      <Footer />
    </div>
  );
}
