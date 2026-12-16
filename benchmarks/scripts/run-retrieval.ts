// Suite A, retrieval: runs every question file in a repo's question folder through
// one tool and scores the ranked file list against expectedPaths.
//   bun benchmarks/scripts/run-retrieval.ts <repoRoot> <questionsDir> openez|codegraph|codegraph-explore|graphify [toolBin]
// openez: code_query (default maxTokens 4000); ranked files are result.sources.
// codegraph: `codegraph context <question> -f json`; ranked files are the order
// in which files first appear in entryPoints, codeBlocks, nodes, relatedFiles.
// codegraph-explore: `codegraph explore <question>` (the codegraph_explore MCP
// tool); ranked files are the order in which file paths first appear in it.
// graphify: `graphify query <question>` (default 2,000-token budget, as its MCP
// query tool) after `graphify extract . --code-only`; ranked files are the order
// in which NODE lines' src= files first appear.
// Tokens are counted on the text an agent would read: answerContext for
// openez, the markdown output of `codegraph context` or `codegraph explore`, the
// text of `graphify query`.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const [repoRoot, questionsDir, tool, codegraphBin = "codegraph"] = process.argv.slice(2);
if (
  !repoRoot ||
  !questionsDir ||
  !["openez", "codegraph", "codegraph-explore", "graphify"].includes(tool ?? "")
) {
  console.error(
    "usage: run-retrieval.ts <repoRoot> <questionsDir> openez|codegraph|codegraph-explore|graphify [toolBin]",
  );
  process.exit(2);
}
const root = path.resolve(repoRoot);
const here = path.resolve(import.meta.dir, "../..");
const { countTokens } = await import(path.join(here, "packages/core/src/tokenizer"));
const { evaluateRetrieval, parseRetrievalCases, summarizeQuality } = await import(
  path.join(here, "packages/indexer/src/retrieval-eval")
);

type Answer = { paths: string[]; tokens: number };

async function openezAnswer(): Promise<(query: string) => Promise<Answer>> {
  const { createRegistryRepository } = await import(path.join(here, "packages/db/src/sqlite"));
  const { ensureGraphReady } = await import(path.join(here, "packages/indexer/src"));
  const { codeQuery } = await import(path.join(here, "packages/core/src/retrieval"));
  const workspace = await createRegistryRepository().getWorkspaceByPath(root);
  if (!workspace) throw new Error(`no openez workspace at ${root}; run 'openez init ${root}'`);
  await ensureGraphReady(workspace.id);
  return async (query) => {
    const result = await codeQuery({
      workspaceId: workspace.id,
      query,
      recordMetrics: false,
      ensureGraph: ensureGraphReady,
    });
    return {
      paths: [...new Set<string>(result.sources.map((source: { path: string }) => source.path))],
      tokens: countTokens(result.answerContext ?? ""),
    };
  };
}

function codegraphAnswer(explore: boolean): (query: string) => Promise<Answer> {
  const run = (args: string[]) =>
    execFileSync(codegraphBin, args, {
      cwd: root,
      encoding: "utf8",
      env: { ...process.env, CODEGRAPH_TELEMETRY: "0" },
      maxBuffer: 64 * 1024 * 1024,
      stdio: ["ignore", "pipe", "ignore"],
    });
  return async (query) => {
    if (explore) {
      const text = run(["explore", query]);
      const files = [
        ...text.matchAll(
          /[\w@.-]+(?:\/[\w@.-]+)*\.(?:tsx?|jsx?|mjs|cjs|py|go|rs|java|rb|cs|cpp|h)\b/g,
        ),
      ]
        .map((match) => match[0])
        .filter((file) => fs.existsSync(path.join(root, file)));
      return { paths: [...new Set(files)], tokens: countTokens(text) };
    }
    const json = JSON.parse(run(["context", query, "-f", "json"]));
    const markdown = run(["context", query]);
    const ordered = [
      ...(json.entryPoints ?? []).map((node: any) => node.filePath),
      ...(json.codeBlocks ?? []).map((block: any) => block.filePath),
      ...(json.nodes ?? []).map((node: any) => node.filePath),
      ...(json.relatedFiles ?? []),
    ].filter((file): file is string => typeof file === "string");
    return { paths: [...new Set(ordered)], tokens: countTokens(markdown) };
  };
}

function graphifyAnswer(): (query: string) => Promise<Answer> {
  const bin = codegraphBin === "codegraph" ? "graphify" : codegraphBin;
  return async (query) => {
    let text = "";
    try {
      text = execFileSync(bin, ["query", query, "--graph", "graphify-out/graph.json"], {
        cwd: root,
        encoding: "utf8",
        maxBuffer: 64 * 1024 * 1024,
        stdio: ["ignore", "pipe", "ignore"],
      });
    } catch (error: any) {
      // Exit 3 (ambiguous) and 4 (no match) still print an answer.
      text = String(error.stdout ?? "");
    }
    const files = [...text.matchAll(/^NODE .+? \[src=([^ \]]+)/gm)].map((match) => match[1]!);
    return { paths: [...new Set(files)], tokens: countTokens(text) };
  };
}

const answer =
  tool === "openez"
    ? await openezAnswer()
    : tool === "graphify"
      ? graphifyAnswer()
      : codegraphAnswer(tool === "codegraph-explore");
const percentile = (values: number[], p: number) => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))]! : 0;
};

const suites: Record<string, unknown> = {};
for (const file of fs
  .readdirSync(questionsDir)
  .filter((name) => name.endsWith(".json"))
  .sort()) {
  const cases = parseRetrievalCases(
    JSON.parse(fs.readFileSync(path.join(questionsDir, file), "utf8")),
  );
  const qualities = [];
  const latencies: number[] = [];
  const tokens: number[] = [];
  const misses: string[] = [];
  for (const testCase of cases) {
    const started = performance.now();
    const result = await answer(testCase.query);
    latencies.push(performance.now() - started);
    tokens.push(result.tokens);
    const quality = evaluateRetrieval(result.paths, testCase.expectedPaths);
    qualities.push(quality);
    if (!quality.hitAt5) misses.push(testCase.query);
  }
  suites[file.replace(/\.json$/, "")] = {
    cases: cases.length,
    ...summarizeQuality(qualities),
    tokensMean: Math.round(
      tokens.reduce((sum, value) => sum + value, 0) / Math.max(tokens.length, 1),
    ),
    latencyP50Ms: Math.round(percentile(latencies, 0.5)),
    latencyP95Ms: Math.round(percentile(latencies, 0.95)),
    missedAt5: misses,
  };
}
console.log(JSON.stringify({ tool, repo: path.basename(root), suites }, null, 2));
