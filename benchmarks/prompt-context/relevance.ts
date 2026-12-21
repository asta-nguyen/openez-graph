// Offline relevance check for the prompt context hook: for each issue in cases.json, run
// `openez hook prompt-context` on the issue title alone and on title + body, and compare the files
// it injects with the files the fix changed. No agent and no model tokens.
//
//   bun benchmarks/prompt-context/relevance.ts            (index this repo first: openez init .)
//
// Issue texts are fetched with `gh api`, so a signed-in gh is needed.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const root = path.resolve(import.meta.dir, "../..");
const cli = path.join(root, "apps/cli/src/cli.ts");
const { repo, cases } = JSON.parse(
  fs.readFileSync(path.join(import.meta.dir, "cases.json"), "utf8"),
);

type Row = {
  issue: number;
  variant: string;
  fired: boolean;
  tokens: number;
  ms: number;
  precision?: number;
  hit: boolean;
  matches: string[];
};
const rows: Row[] = [];
for (const { issue, changedFiles } of cases as Array<{ issue: number; changedFiles: string[] }>) {
  const fetched = spawnSync("gh", ["api", `repos/${repo}/issues/${issue}`], { encoding: "utf8" });
  const { title, body } = JSON.parse(fetched.stdout);
  for (const [variant, prompt] of [
    ["title", title],
    ["full", `${title}\n\n${body ?? ""}`],
  ]) {
    const started = performance.now();
    const run = spawnSync(
      process.execPath,
      [cli, "hook", "prompt-context", "--format", "json", "--path", root, "--prompt", prompt],
      { encoding: "utf8" },
    );
    const ms = Math.round(performance.now() - started);
    const result = JSON.parse(run.stdout);
    const paths: string[] = (result.matches ?? []).map((m: { path: string }) => m.path);
    const hits = paths.filter((p) => changedFiles.includes(p));
    rows.push({
      issue,
      variant,
      fired: Boolean(result.context),
      tokens: result.tokens ?? 0,
      ms,
      precision: paths.length > 0 ? hits.length / paths.length : undefined,
      hit: hits.length > 0,
      matches: (result.matches ?? []).map(
        (m: { kind: string; resolved: string }) => `${m.kind}:${m.resolved}`,
      ),
    });
  }
}
for (const row of rows) console.log(JSON.stringify(row));
for (const variant of ["title", "full"]) {
  const all = rows.filter((r) => r.variant === variant);
  const fired = all.filter((r) => r.fired);
  const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);
  console.log(
    `${variant}: fired ${fired.length}/${all.length}, a changed file in ${fired.filter((r) => r.hit).length}/${fired.length}, ` +
      `mean file precision ${mean(fired.map((r) => r.precision ?? 0)).toFixed(2)}, mean tokens ${Math.round(mean(fired.map((r) => r.tokens)))}, ` +
      `mean time ${Math.round(mean(all.map((r) => r.ms)))} ms`,
  );
}
