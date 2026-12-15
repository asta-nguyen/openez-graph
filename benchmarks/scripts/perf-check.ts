// Suite A, release check for speed and size: measures OpenEZ on each benchmark repo and
// compares the result with benchmarks/results/perf-baseline.json, so a slower index or a
// bigger database does not slip into a release unnoticed.
//   bun benchmarks/scripts/perf-check.ts excalidraw=<path> fastapi=<path> [--write-baseline]
// Each path must be a clean checkout at the commit in benchmarks/repos.json. Measures the
// full index, the first graph query, a one-file update and the index size (median of RUNS
// runs, default 3, through run-perf.sh), then code_query p50/p95 over the repo's questions.
// Exits 1 when a value is worse than the baseline by more than the allowed margin.
// --write-baseline saves the new numbers instead. Numbers depend on the machine, so compare
// runs made on the same machine.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

type Metrics = {
  indexMs: number;
  firstQueryMs: number;
  updateOneFileMs: number;
  sizeMb: number;
  queryP50Ms: number;
  queryP95Ms: number;
};

// A value fails when it exceeds baseline * (1 + ratio) and also baseline + floor, so
// small timings do not fail on noise.
const LIMITS: Record<keyof Metrics, { ratio: number; floor: number }> = {
  indexMs: { ratio: 0.25, floor: 500 },
  firstQueryMs: { ratio: 0.25, floor: 200 },
  updateOneFileMs: { ratio: 0.25, floor: 200 },
  sizeMb: { ratio: 0.15, floor: 5 },
  queryP50Ms: { ratio: 0.25, floor: 20 },
  queryP95Ms: { ratio: 0.25, floor: 40 },
};

const here = path.resolve(import.meta.dir, "../..");
const baselinePath = path.join(here, "benchmarks/results/perf-baseline.json");
const repos = JSON.parse(
  fs.readFileSync(path.join(here, "benchmarks/repos.json"), "utf8"),
) as Record<string, { touchFile: string }>;

const args = process.argv.slice(2);
const writeBaseline = args.includes("--write-baseline");
const targets = args
  .filter((arg) => arg !== "--write-baseline")
  .map((arg) => {
    const [name, repoPath] = arg.split("=");
    if (!name || !repoPath || !repos[name]) {
      console.error(
        `usage: perf-check.ts <name>=<path>... [--write-baseline]; names: ${Object.keys(repos).join(", ")}`,
      );
      process.exit(2);
    }
    return { name, root: path.resolve(repoPath) };
  });
if (targets.length === 0) {
  console.error("usage: perf-check.ts <name>=<path>... [--write-baseline]");
  process.exit(2);
}

function measure(name: string, root: string): Metrics {
  const perf = JSON.parse(
    execFileSync(
      "bash",
      [path.join(here, "benchmarks/scripts/run-perf.sh"), root, repos[name]!.touchFile, "none"],
      {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "inherit"],
      },
    ),
  ).openez;

  // code_query latency on a fresh index registered in a scratch registry.
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "openez-perf-"));
  try {
    const env = {
      ...process.env,
      EMBEDDING_PROVIDER: "none",
      AI_MEMORY_REGISTRY_DB_PATH: path.join(scratch, "registry.sqlite"),
    };
    execFileSync("bun", [path.join(here, "apps/cli/src/cli.ts"), "init", root], {
      env,
      stdio: "ignore",
    });
    const retrieval = JSON.parse(
      execFileSync(
        "bun",
        [
          path.join(here, "benchmarks/scripts/run-retrieval.ts"),
          root,
          path.join(here, "benchmarks/questions", name),
          "openez",
        ],
        { env, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
      ),
    ) as { suites: Record<string, { latencyP50Ms: number; latencyP95Ms: number }> };
    const suites = Object.values(retrieval.suites);
    return {
      indexMs: perf.indexMs,
      firstQueryMs: perf.firstQueryMs,
      updateOneFileMs: perf.updateOneFileMs,
      sizeMb: perf.sizeMb,
      queryP50Ms: Math.max(...suites.map((suite) => suite.latencyP50Ms)),
      queryP95Ms: Math.max(...suites.map((suite) => suite.latencyP95Ms)),
    };
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

const baseline: Record<string, Metrics> = fs.existsSync(baselinePath)
  ? JSON.parse(fs.readFileSync(baselinePath, "utf8")).repos
  : {};
const results: Record<string, Metrics> = {};
const failures: string[] = [];

for (const { name, root } of targets) {
  console.error(`Measuring ${name}...`);
  const current = measure(name, root);
  results[name] = current;
  const base = baseline[name];
  for (const key of Object.keys(LIMITS) as Array<keyof Metrics>) {
    const was = base?.[key];
    const now = current[key];
    const { ratio, floor } = LIMITS[key];
    const worse = was !== undefined && now > was * (1 + ratio) && now > was + floor;
    if (worse) failures.push(`${name} ${key}: ${was} -> ${now}`);
    console.log(
      `${name.padEnd(11)} ${key.padEnd(16)} ${String(was ?? "-").padStart(7)} -> ${String(now).padStart(7)}${worse ? "  WORSE" : ""}`,
    );
  }
}

if (writeBaseline) {
  const merged = { ...baseline, ...results };
  fs.mkdirSync(path.dirname(baselinePath), { recursive: true });
  fs.writeFileSync(
    baselinePath,
    `${JSON.stringify({ note: "Machine-dependent; compare runs on the same machine.", repos: merged }, null, 2)}\n`,
  );
  console.log(`Wrote ${path.relative(here, baselinePath)}`);
} else if (failures.length > 0) {
  console.log(`\n${failures.length} value(s) worse than the baseline:\n${failures.join("\n")}`);
  process.exit(1);
}
