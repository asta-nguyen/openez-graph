// Scores a tool's caller lists against a ground-truth file from ts-callers.ts or
// py-callers.py. Usage:
//   bun benchmarks/scripts/score-callers.ts <repoRoot> <truth.json> openez|codegraph|graphify [toolBin]
// Set SHOW_MISSED=1 to print every missed call site to stderr.
// A true call site counts as found when the tool reports a caller in the same
// file whose range contains the call (an openez function caller), or lists the
// call's exact line (openez top-level code, CodeGraph, Graphify). A reported caller is
// correct when it holds at least one true call site. Line precision is the
// share of exactly reported lines that are true call sites; for an openez
// function caller that is the call-site line its card shows.
import { execFileSync } from "node:child_process";
import path from "node:path";
import fs from "node:fs";

const [repoRoot, truthFile, tool, codegraphBin = "codegraph"] = process.argv.slice(2);
const root = path.resolve(repoRoot!);
const truth: Record<string, { calls: Array<{ path: string; line: number; topLevel: boolean }> }> =
  JSON.parse(fs.readFileSync(truthFile!, "utf8"));

// `lines` decides which call sites a caller covers; `shown` (default: `lines`) are the
// exact lines the tool prints, scored for line precision.
type Reported = { path: string; start: number; end: number; lines?: number[]; shown?: number[] };

async function openezCallers(): Promise<(key: string) => Promise<Reported[]>> {
  const here = path.resolve(import.meta.dir, "../..");
  const { createRegistryRepository } = await import(path.join(here, "packages/db/src/sqlite"));
  const { ensureGraphReady } = await import(path.join(here, "packages/indexer/src"));
  const { symbolCard, createSourceReader } = await import(path.join(here, "packages/core/src"));
  const workspace = await createRegistryRepository().getWorkspaceByPath(root);
  if (!workspace) throw new Error(`no openez workspace at ${root}`);
  await ensureGraphReady(workspace.id);
  const readLines = createSourceReader(root);
  return async (key) => {
    const lookupCard = (reference: string) =>
      symbolCard({ workspaceId: workspace.id, reference, maxTokens: 0, listLimit: 200, readLines });
    // Python methods are labeled `Class::method` in openez.
    const card =
      (await lookupCard(key)) ??
      (key.endsWith(".py") || key.includes(".py#")
        ? await lookupCard(key.replace(/\.(?=[^#]*$)/, "::"))
        : null);
    return (card?.callers ?? []).map((caller: any) =>
      caller.scope === "module"
        ? { path: caller.path, start: 0, end: 0, lines: caller.callLines ?? [] }
        : {
            path: caller.path,
            start: caller.startLine,
            end: caller.endLine ?? caller.startLine,
            shown: caller.callLine ? [caller.callLine] : [],
          },
    );
  };
}

function codegraphCallers(): (key: string) => Promise<Reported[]> {
  return async (key) => {
    const [file, qualified] = key.split("#");
    const name = qualified!.split(".").at(-1)!;
    const out = execFileSync(
      codegraphBin,
      ["callers", name, "--file", file!, "--json", "-l", "1000"],
      {
        cwd: root,
        encoding: "utf8",
        env: { ...process.env, CODEGRAPH_TELEMETRY: "0" },
        maxBuffer: 64 * 1024 * 1024,
      },
    );
    const parsed = JSON.parse(out);
    const callers = (parsed.definitions ?? []).flatMap((entry: any) => entry.callers ?? []);
    return callers.map((caller: any) => ({
      path: caller.filePath,
      start: caller.startLine,
      end: caller.startLine,
      lines: caller.lines ?? [],
    }));
  };
}

// Graphify (`graphifyy`, after `graphify extract . --code-only`) prints one call site per line:
// `path:line  caller()`. Sites in the same caller become one reported caller.
function graphifyCallers(): (key: string) => Promise<Reported[]> {
  return async (key) => {
    const [file, qualified] = key.split("#");
    const name = qualified!.split(/\.|::/).at(-1)!;
    let out = "";
    try {
      out = execFileSync(
        codegraphBin === "codegraph" ? "graphify" : codegraphBin,
        ["callers", `${file}:${name}`, "--graph", "graphify-out/graph.json"],
        { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
      );
    } catch (error: any) {
      // Exit 3 (ambiguous) and 4 (no match) still print what was found.
      out = String(error.stdout ?? "");
    }
    const byCaller = new Map<string, Reported>();
    for (const match of out.matchAll(/^(\S+?):(\d+)\s+(.+)$/gm)) {
      const [, sitePath, line, caller] = match;
      const id = `${sitePath}\0${caller}`;
      const entry = byCaller.get(id) ?? { path: sitePath!, start: 0, end: 0, lines: [] };
      entry.lines!.push(Number(line));
      byCaller.set(id, entry);
    }
    return [...byCaller.values()];
  };
}

const lookup =
  tool === "openez"
    ? await openezCallers()
    : tool === "graphify"
      ? graphifyCallers()
      : codegraphCallers();
const contains = (reported: Reported, call: { path: string; line: number }) =>
  reported.path === call.path &&
  (reported.lines?.length
    ? reported.lines.includes(call.line)
    : call.line >= reported.start && call.line <= reported.end);

const rows = [];
let truthTotal = 0;
let foundTotal = 0;
let reportedTotal = 0;
let correctTotal = 0;
let linesTotal = 0;
let linesTrue = 0;
for (const [key, entry] of Object.entries(truth)) {
  const calls = entry.calls;
  const started = performance.now();
  const reported = await lookup(key);
  const ms = Math.round(performance.now() - started);
  const found = calls.filter((call) => reported.some((r) => contains(r, call))).length;
  if (process.env.SHOW_MISSED)
    for (const call of calls)
      if (!reported.some((r) => contains(r, call)))
        console.error(`missed ${key} <- ${call.path}:${call.line}`);
  const correct = reported.filter((r) => calls.some((call) => contains(r, call))).length;
  truthTotal += calls.length;
  foundTotal += found;
  reportedTotal += reported.length;
  correctTotal += correct;
  for (const r of reported)
    for (const line of r.shown ?? r.lines ?? []) {
      linesTotal++;
      if (calls.some((call) => call.path === r.path && call.line === line)) linesTrue++;
    }
  rows.push({
    symbol: key.split("#")[1],
    callSites: calls.length,
    recall: calls.length ? +(found / calls.length).toFixed(3) : 1,
    reported: reported.length,
    precision: reported.length ? +(correct / reported.length).toFixed(3) : 1,
    ms,
  });
}
console.log(
  JSON.stringify(
    {
      tool,
      callSites: truthTotal,
      recall: +(foundTotal / Math.max(truthTotal, 1)).toFixed(3),
      reportedCallers: reportedTotal,
      precision: +(correctTotal / Math.max(reportedTotal, 1)).toFixed(3),
      reportedLines: linesTotal,
      linePrecision: linesTotal ? +(linesTrue / linesTotal).toFixed(3) : null,
      symbols: rows,
    },
    null,
    2,
  ),
);
