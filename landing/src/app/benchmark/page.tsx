import type { Metadata } from "next";
import { ArrowRight, TriangleAlert } from "lucide-react";
import { Footer } from "../components/footer";
import { SiteHeader } from "../components/site-header";
import { BarList, StatCard, ToolLegend, type Bar } from "../components/bench-chart";
import { REPO_URL } from "@/lib/site";
import {
  callers,
  caveats,
  concept,
  megabytes,
  percent,
  repos,
  score,
  seconds,
  speed,
  tools,
  worse,
  type SpeedScores,
} from "@/lib/benchmark-data";

export const metadata: Metadata = {
  title: "Benchmark: OpenEZ, CodeGraph and Graphify",
  description:
    "OpenEZ, CodeGraph and Graphify measured on four public repositories: who calls a function, finding the right file, index time, and where OpenEZ does worse.",
  alternates: { canonical: "/benchmark" },
};

const BENCH_URL = `${REPO_URL}/blob/main/benchmarks/README.md`;

const openezRecall = callers.openez.map((scores) => scores[0]);
const openezWrong = callers.openez.map((scores) => 1 - scores[1]);
const codegraphWrong = callers.codegraph.map((scores) => 1 - scores[1]);

function callerBars(repoIndex: number, metric: 0 | 1): Bar[] {
  return tools.map((tool) => {
    const value = callers[tool.id][repoIndex]![metric];
    return { label: tool.name, series: tool.id, value, display: percent(value) };
  });
}

function speedBars(repoIndex: number, metric: keyof SpeedScores): Bar[] {
  const format = metric === "size" ? megabytes : seconds;
  return tools.map((tool) => {
    const value = speed[tool.id][repoIndex]![metric];
    return { label: tool.name, series: tool.id, value, display: format(value) };
  });
}

function SectionTitle({ id, title, children }: { id: string; title: string; children: string }) {
  return (
    <div className="mb-6 max-w-2xl">
      <h2 id={id} className="mb-2 text-2xl font-black tracking-tight">
        {title}
      </h2>
      <p className="text-sm leading-relaxed text-muted-foreground">{children}</p>
    </div>
  );
}

function RepoTitle({ index }: { index: number }) {
  const repo = repos[index]!;
  return (
    <div className="mb-4">
      <h3 className="text-base font-semibold">
        {repo.name} <span className="text-xs font-normal text-muted-foreground">· {repo.lang}</span>
      </h3>
      <p className="text-xs text-muted-foreground">{repo.size}</p>
    </div>
  );
}

export default function BenchmarkPage() {
  return (
    <div className="min-h-svh overflow-x-clip bg-background text-foreground dot-grid">
      <SiteHeader />

      <main className="mx-auto max-w-5xl px-6 pb-24 pt-28">
        <header className="mb-10 max-w-2xl">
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

        <section
          aria-label="Headline numbers"
          className="mb-16 grid gap-4 sm:grid-cols-2 lg:grid-cols-4"
        >
          <StatCard
            value={`${percent(Math.min(...openezRecall))}+`}
            label="of callers found"
            detail="On every repo. CodeGraph finds 99.5 to 100%, Graphify 59 to 96%."
          />
          <StatCard
            value={`≤ ${percent(Math.max(...openezWrong))}`}
            label="wrong callers"
            detail={`CodeGraph reports up to ${percent(Math.max(...codegraphWrong))} wrong callers, on excalidraw.`}
          />
          <StatCard
            value="3.1x"
            label="faster full index on zed"
            detail="29 s against 90 s for CodeGraph and 105 s for Graphify. Fastest on all four repos."
          />
          <StatCard
            tone="tradeoff"
            value="627 MB"
            label="largest index on zed"
            detail="Largest on three of the four repos. On fastapi: 86 MB against 36 to 37 MB."
          />
        </section>

        <ToolLegend className="mb-8" />

        <section aria-labelledby="callers" className="mb-16">
          <SectionTitle id="callers" title="Who calls a function">
            Callers found: share of true call sites found. Correct callers: share of reported
            callers that really call the function. Higher is better for both.
          </SectionTitle>
          <div className="grid gap-4 md:grid-cols-2">
            {repos.map((repo, index) => (
              <div key={repo.id} className="rounded-xl border bg-card p-5">
                <RepoTitle index={index} />
                <div className="space-y-5">
                  <BarList title="Callers found" bars={callerBars(index, 0)} max={1} />
                  <BarList title="Correct callers" bars={callerBars(index, 1)} max={1} />
                </div>
              </div>
            ))}
          </div>
        </section>

        <section aria-labelledby="speed" className="mb-16">
          <SectionTitle id="speed" title="Index time and size">
            Full index, update after changing one file, and index on disk. Shorter bars are better.
            OpenEZ&apos;s full index includes its call graph.
          </SectionTitle>
          <div className="grid gap-4 md:grid-cols-2">
            {repos.map((repo, index) => (
              <div key={repo.id} className="rounded-xl border bg-card p-5">
                <RepoTitle index={index} />
                <div className="space-y-5">
                  <BarList
                    title="Full index"
                    hint="lower is better"
                    bars={speedBars(index, "index")}
                  />
                  <BarList
                    title="One-file update"
                    hint="lower is better"
                    bars={speedBars(index, "update")}
                  />
                  <BarList
                    title="Index on disk"
                    hint="lower is better"
                    bars={speedBars(index, "size")}
                  />
                </div>
              </div>
            ))}
          </div>
        </section>

        <section aria-labelledby="concept" className="mb-16">
          <SectionTitle id="concept" title="Finding the right file">
            Questions in plain words that avoid file and symbol names, such as how arrows are routed
            around shapes. Recall@5: share of questions with an expected file in the first five
            results. Tokens: size of the answer an agent reads.
          </SectionTitle>
          <div className="grid gap-4 md:grid-cols-2">
            {concept.map((group) => (
              <div key={group.repo} className="rounded-xl border bg-card p-5">
                <h3 className="mb-4 text-base font-semibold">
                  {group.repo}{" "}
                  <span className="text-xs font-normal text-muted-foreground">
                    · {group.questions} questions
                  </span>
                </h3>
                <div className="space-y-5">
                  <BarList
                    title="Recall@5"
                    hint="higher is better"
                    max={1}
                    bars={group.rows.map((row) => ({
                      label: row.tool,
                      series: row.series,
                      value: row.recall,
                      display: score(row.recall),
                    }))}
                  />
                  <BarList
                    title="Tokens per answer"
                    hint="lower is better"
                    bars={group.rows.map((row) => ({
                      label: row.tool,
                      series: row.series,
                      value: row.tokens,
                      display: row.tokens.toLocaleString("en-US"),
                    }))}
                  />
                </div>
              </div>
            ))}
          </div>
          <p className="mt-4 text-xs leading-relaxed text-muted-foreground">
            On questions that name a symbol or ask who uses it, OpenEZ scores 1.00 Recall@5 on both
            repos.
          </p>
        </section>

        <section aria-labelledby="worse" className="mb-16 grid gap-4 md:grid-cols-2">
          <div className="rounded-xl border bg-card p-5 bench-card--tradeoff">
            <h2
              id="worse"
              className="mb-3 flex items-center gap-2 text-xl font-black tracking-tight"
            >
              <TriangleAlert className="h-5 w-5 text-amber-300" aria-hidden="true" />
              Where OpenEZ does worse
            </h2>
            <ul className="list-disc space-y-2 pl-5 text-sm leading-relaxed text-muted-foreground marker:text-amber-300">
              {worse.map((item) => (
                <li key={item}>{item}</li>
              ))}
            </ul>
          </div>
          <div className="rounded-xl border bg-card p-5">
            <h2 id="limits" className="mb-3 text-xl font-black tracking-tight">
              Limits of this benchmark
            </h2>
            <ul className="list-disc space-y-2 pl-5 text-sm leading-relaxed text-muted-foreground marker:text-primary">
              {caveats.map((caveat) => (
                <li key={caveat}>{caveat}</li>
              ))}
            </ul>
          </div>
        </section>

        <details className="mb-12 rounded-xl border bg-card p-5">
          <summary className="cursor-pointer text-sm font-semibold">
            All numbers in one table
          </summary>
          <div className="mt-4 overflow-x-auto">
            <table className="w-full min-w-[640px] text-left text-sm">
              <thead className="text-xs text-muted-foreground">
                <tr className="border-b">
                  <th className="py-2 pr-3 font-medium">Repo</th>
                  <th className="py-2 pr-3 font-medium">Tool</th>
                  <th className="py-2 pr-3 text-right font-medium">Recall</th>
                  <th className="py-2 pr-3 text-right font-medium">Caller prec.</th>
                  <th className="py-2 pr-3 text-right font-medium">Line prec.</th>
                  <th className="py-2 pr-3 text-right font-medium">Index</th>
                  <th className="py-2 pr-3 text-right font-medium">Update</th>
                  <th className="py-2 text-right font-medium">Size</th>
                </tr>
              </thead>
              <tbody className="tabular-nums">
                {repos.map((repo, index) =>
                  tools.map((tool) => {
                    const [recall, precision, lines] = callers[tool.id][index]!;
                    const timing = speed[tool.id][index]!;
                    return (
                      <tr key={`${repo.id}-${tool.id}`} className="border-b last:border-0">
                        <td className="py-2 pr-3">{tool.id === "openez" ? repo.name : ""}</td>
                        <td className="py-2 pr-3">{tool.name}</td>
                        <td className="py-2 pr-3 text-right">{score(recall)}</td>
                        <td className="py-2 pr-3 text-right">{score(precision)}</td>
                        <td className="py-2 pr-3 text-right">{score(lines)}</td>
                        <td className="py-2 pr-3 text-right">{seconds(timing.index)}</td>
                        <td className="py-2 pr-3 text-right">{seconds(timing.update)}</td>
                        <td className="py-2 text-right">{megabytes(timing.size)}</td>
                      </tr>
                    );
                  }),
                )}
              </tbody>
            </table>
            <p className="mt-3 text-xs leading-relaxed text-muted-foreground">
              Line precision: share of printed line numbers that are real calls. OpenEZ prints one
              line per calling function, the others print every call line.
            </p>
          </div>
        </details>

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
