import fs from "node:fs";

import type { Command } from "commander";

import {
  affectedTests,
  callPath,
  codeImpact,
  isValidGitRef,
  type AffectedTestsResult,
  type CallPathResult,
  type CodeImpactResult,
  type GraphNodeRef,
} from "@openez-graph/core";
import { createBlobParser, ensureGraphReady, indexWorkspace } from "@openez-graph/indexer";

import {
  EXIT_CODES,
  failQuery,
  positiveInteger,
  printQueryResult,
  quietly,
  resolveReadWorkspace,
  type QueryOutputOptions,
} from "./query-output";

// ── openez impact / openez tests / openez path ──
// Shell versions of the code_impact, affected_tests and call_path MCP tools.
//
// Output, `--json` and exit codes follow query-output.ts: one JSON document on
// stdout, errors included; exit 0 = answer printed, 1 = error, 2 = nothing
// matched (or no path), 3 = ambiguous name (answer printed for every match).

/** printQueryResult with the not-found exit code too, for answers that are
 *  printed (a result with `unresolved`, or `found: false`) but match nothing. */
function printResult(
  options: QueryOutputOptions,
  data: unknown,
  text: () => string,
  exitCode: number = EXIT_CODES.ok,
): void {
  printQueryResult(options, data, text, { ambiguous: exitCode === EXIT_CODES.ambiguous });
  if (exitCode === EXIT_CODES.notFound) process.exitCode = EXIT_CODES.notFound;
}

// ── shared option handling ──

interface ChangeOptions extends QueryOutputOptions {
  path?: string;
  diff?: boolean;
  ref?: string;
  staged?: boolean;
  stdin?: boolean;
  verbose?: boolean;
}

function readStdinLines(): string[] {
  try {
    return fs
      .readFileSync(0, "utf8")
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
  } catch {
    return [];
  }
}

/** Targets from arguments and `--stdin`, checked against the diff options. */
function changeTargets(targets: string[], options: ChangeOptions): string[] {
  const all = [...targets, ...(options.stdin ? readStdinLines() : [])];
  const useDiff = Boolean(options.diff || options.ref || options.staged);
  if (options.ref && options.staged) {
    failQuery(options, "error", "Error: --ref cannot be combined with --staged.");
  }
  if (options.ref && !isValidGitRef(options.ref)) {
    failQuery(
      options,
      "error",
      `Error: invalid git ref '${options.ref}'. Ref must not start with '-', must not contain shell metacharacters or control characters, and must be a valid rev expression (e.g. HEAD, HEAD~1, main, origin/main, main..HEAD).`,
    );
  }
  if (all.length > 0 && useDiff) {
    failQuery(options, "error", "Error: pass symbols/files or --diff/--ref/--staged, not both.");
  }
  if (all.length === 0 && !useDiff) {
    failQuery(
      options,
      "error",
      options.stdin
        ? "Error: --stdin read no symbols or files."
        : "Error: pass at least one symbol or file, or use --diff, --ref <ref> or --staged.",
    );
  }
  return all;
}

function edgeTypeList(value: string | undefined): string[] | undefined {
  if (!value) return undefined;
  return value
    .split(",")
    .map((type) => type.trim())
    .filter((type) => type.length > 0);
}

async function prepare<T>(
  workspaceId: string,
  options: { verbose?: boolean; json?: boolean },
  work: () => Promise<T>,
): Promise<T> {
  try {
    return await quietly(Boolean(options.verbose), async () => {
      await indexWorkspace({ workspaceId, mode: "incremental" });
      await ensureGraphReady(workspaceId);
      return work();
    });
  } catch (error) {
    failQuery(options, "error", `Error: ${error instanceof Error ? error.message : String(error)}`);
  }
}

// ── text formatting ──

function location(node: GraphNodeRef): string {
  if (node.scope === "module") return `${node.path ?? "?"}`;
  const line = node.startLine === undefined ? "" : `:${node.startLine}`;
  return `${node.path ?? "?"}${line}`;
}

function describeNode(node: GraphNodeRef): string {
  return node.scope === "module" || node.scope === "file"
    ? `${node.label === node.path ? "" : `${node.label} `}${location(node)}`.trim()
    : `${node.label} (${location(node)})`;
}

function changedSummary(changed: GraphNodeRef[]): string {
  if (changed.length === 0) return "nothing in the graph";
  const shown = changed.slice(0, 3).map(describeNode).join(", ");
  return changed.length > 3 ? `${shown} and ${changed.length - 3} more` : shown;
}

function noteLines(result: {
  ambiguous?: Array<{ reference: string; matches: number; seeded: number }>;
  unresolved?: string[];
  warnings?: string[];
}): string[] {
  const lines: string[] = [];
  for (const entry of result.ambiguous ?? []) {
    // Past the seed cap, the core adds a warning that says how many were used.
    if (entry.seeded < entry.matches) continue;
    lines.push(
      `'${entry.reference}' matches ${entry.matches} symbols; all were used. Pass path#symbol to pick one.`,
    );
  }
  if (result.unresolved && result.unresolved.length > 0) {
    lines.push(`Not in the index: ${result.unresolved.join(", ")}`);
  }
  for (const warning of result.warnings ?? []) lines.push(`Note: ${warning}`);
  return lines;
}

/** Exit code for a result: 2 when nothing named was found, 3 when a name was ambiguous. */
function resultExitCode(result: {
  changed: GraphNodeRef[];
  ambiguous?: unknown[];
  unresolved?: string[];
}): number {
  if (result.changed.length === 0 && (result.unresolved?.length ?? 0) > 0) {
    return EXIT_CODES.notFound;
  }
  return (result.ambiguous?.length ?? 0) > 0 ? EXIT_CODES.ambiguous : EXIT_CODES.ok;
}

function formatImpact(result: CodeImpactResult): string {
  const lines: string[] = [];
  if (!result.changedFiles && result.changed.length === 0) {
    lines.push("No indexed symbol or file matches. Try 'openez query <name>' to find the name.");
  } else if (result.changedFiles && result.changed.length === 0) {
    lines.push(
      result.changedFiles.length === 0
        ? "No changes in the git diff."
        : `The diff touches ${result.changedFiles.length} file(s) but no indexed symbol.`,
    );
  } else {
    const fileCount = `${result.files.length}${result.truncated ? "+" : ""}`;
    lines.push(
      `Impact of ${changedSummary(result.changed)}: ${result.totalAffected} affected` +
        (result.totalAffected > 0 ? ` in ${fileCount} file(s)` : "") +
        `, up to ${result.depthLimit} hop(s).`,
    );
  }
  let depth = 0;
  for (const entry of result.affected) {
    if (entry.depth !== depth) {
      depth = entry.depth;
      const count = result.byDepth.find((item) => item.depth === depth)?.count ?? 0;
      lines.push(`Depth ${depth} (${count}):`);
    }
    const relation = entry.relation === "calls" ? "calls" : entry.relation;
    lines.push(
      `  ${location(entry)} ${entry.label}${entry.test ? " [test]" : ""}  ${relation} ${entry.via}`,
    );
  }
  if (result.affected.length < result.totalAffected) {
    lines.push(
      `… ${result.totalAffected - result.affected.length} more (raise --limit, or use --json)`,
    );
  }
  for (const deleted of result.deletedSymbols ?? []) {
    lines.push(`Deleted: ${deleted.label} (${location(deleted)})`);
  }
  lines.push(...noteLines(result));
  return lines.join("\n");
}

function formatTests(result: AffectedTestsResult, listOnly: boolean): string {
  if (listOnly) return result.tests.map((file) => file.path).join("\n");
  const lines: string[] = [];
  lines.push(
    result.changed.length === 0 && !result.changedFiles
      ? "No indexed symbol or file matches. Try 'openez query <name>' to find the name."
      : result.total === 0
        ? `No test files found for ${changedSummary(result.changed)}.`
        : `${result.total} test file(s) for ${changedSummary(result.changed)}:`,
  );
  for (const file of result.tests) {
    let reason: string;
    if (file.reason === "changed") reason = "changed";
    else if (file.reason === "imports") reason = "imports a changed file";
    else {
      const cases = file.cases?.map((entry) => entry.label).join(", ");
      reason = `calls, ${file.depth} hop(s)${cases ? `: ${cases}` : ""}`;
    }
    lines.push(`${file.path}  (${reason})`);
  }
  if (result.tests.length < result.total) {
    lines.push(`… ${result.total - result.tests.length} more (raise --limit)`);
  }
  lines.push(...noteLines(result));
  return lines.join("\n");
}

function formatPath(result: CallPathResult, from: string, to: string): string {
  const lines: string[] = [];
  if (!result.found) {
    lines.push(result.hint ?? `No path from '${from}' to '${to}'.`);
  } else {
    const count =
      (result.totalPaths ?? result.paths.length) > result.paths.length
        ? `${result.paths.length} of ${result.totalPaths}`
        : `${result.paths.length}`;
    lines.push(`${from} → ${to}: ${result.length} hop(s), ${count} shortest path(s)`);
    result.paths.forEach((steps, index) => {
      steps.forEach((step, position) => {
        const prefix = position === 0 ? `${index + 1}. ` : "   → ";
        const call =
          step.callLine !== undefined
            ? `, ${step.relation ?? "calls"} at line ${step.callLine}`
            : step.relation && step.relation !== "calls"
              ? `, ${step.relation}`
              : "";
        lines.push(`${prefix}${describeNode(step)}${call}`);
      });
    });
  }
  lines.push(...noteLines(result));
  return lines.join("\n");
}

// ── commands ──

function addChangeOptions(command: Command): Command {
  return command
    .argument("[targets...]", "symbols or files: name, Class.method, path#symbol, path:line, file")
    .option("--diff", "use the symbols changed in the git diff (working tree vs HEAD)")
    .option("-r, --ref <ref>", "diff against this git ref or range instead")
    .option("-s, --staged", "diff staged changes only")
    .option("--stdin", "also read symbols or files from stdin, one per line")
    .option("-p, --path <path>", "project directory (default: current directory)")
    .option("-j, --json", "print JSON")
    .option("-v, --verbose", "show indexing logs");
}

export function registerGraphAnalysisCommands(program: Command): void {
  addChangeOptions(
    program
      .command("impact")
      .description(
        "Show what a change reaches: callers of the symbols (or of the git diff), their callers, and subtypes, up to --depth hops",
      ),
  )
    .option("-d, --depth <number>", "hops to follow (max 10)", "3")
    .option("-l, --limit <number>", "most affected symbols to list", "100")
    .option("-e, --edge-types <list>", "edges to follow (default calls,extends,implements)")
    .action(async (targets: string[], options: ChangeOptions & Record<string, string>) => {
      const depth = Math.min(10, positiveInteger(options.depth!, "--depth", options));
      const limit = Math.min(1000, positiveInteger(options.limit!, "--limit", options));
      const references = changeTargets(targets, options);
      const workspace = await resolveReadWorkspace(options.path, options);
      const result = await prepare(workspace.id, options, () =>
        codeImpact({
          workspaceId: workspace.id,
          targets: references,
          diff: options.diff === true || undefined,
          ref: options.ref,
          staged: options.staged === true || undefined,
          depth,
          limit,
          edgeTypes: edgeTypeList(options.edgeTypes),
          parseBlob: createBlobParser(),
        }),
      );
      printResult(options, result, () => formatImpact(result), resultExitCode(result));
    });

  addChangeOptions(
    program
      .command("tests")
      .description(
        "List the test files to run for a change: tests that call into the symbols or files (or the git diff), import a changed file, or changed",
      ),
  )
    .option("-d, --depth <number>", "call hops to follow (max 20)", "8")
    .option("-l, --limit <number>", "most test files to list (default 200, 1000 with --list)")
    .option("--no-imports", "leave out test files that only import a changed file")
    .option("--list", "print only the test file paths, one per line")
    .action(
      async (
        targets: string[],
        options: ChangeOptions & {
          depth: string;
          limit?: string;
          imports: boolean;
          list?: boolean;
        },
      ) => {
        const depth = Math.min(20, positiveInteger(options.depth, "--depth", options));
        const limit = Math.min(
          1000,
          positiveInteger(options.limit ?? (options.list ? "1000" : "200"), "--limit", options),
        );
        const references = changeTargets(targets, options);
        const workspace = await resolveReadWorkspace(options.path, options);
        const result = await prepare(workspace.id, options, () =>
          affectedTests({
            workspaceId: workspace.id,
            targets: references,
            diff: options.diff === true || undefined,
            ref: options.ref,
            staged: options.staged === true || undefined,
            depth,
            limit,
            imports: options.imports,
            parseBlob: createBlobParser(),
          }),
        );
        const exitCode = resultExitCode(result);
        if (options.list && !options.json) {
          // Paths only, for piping into a test runner; notes stay off stdout.
          if (result.tests.length > 0) console.log(formatTests(result, true));
          for (const line of noteLines(result)) console.error(line);
          if (result.tests.length < result.total) {
            console.error(
              `Listed ${result.tests.length} of ${result.total} test files; raise --limit to list them all.`,
            );
          }
          if (exitCode !== EXIT_CODES.ok) process.exitCode = exitCode;
          return;
        }
        printResult(options, result, () => formatTests(result, false), exitCode);
      },
    );

  program
    .command("path")
    .description("Show how one symbol reaches another: the shortest call chains, with call lines")
    .argument("<from>", "start symbol: name, Class.method, path#symbol or path:line")
    .argument("<to>", "end symbol: name, Class.method, path#symbol or path:line")
    .option("-d, --max-depth <number>", "longest path to look for (max 20)", "10")
    .option("-l, --limit <number>", "most shortest paths to print (max 20)", "3")
    .option("-e, --edge-types <list>", "edges to follow (default calls)")
    .option("-p, --path <path>", "project directory (default: current directory)")
    .option("-j, --json", "print JSON")
    .option("-v, --verbose", "show indexing logs")
    .action(
      async (
        from: string,
        to: string,
        options: QueryOutputOptions & {
          maxDepth: string;
          limit: string;
          edgeTypes?: string;
          path?: string;
          verbose?: boolean;
        },
      ) => {
        const maxDepth = Math.min(20, positiveInteger(options.maxDepth, "--max-depth", options));
        const limit = Math.min(20, positiveInteger(options.limit, "--limit", options));
        const workspace = await resolveReadWorkspace(options.path, options);
        const result = await prepare(workspace.id, options, () =>
          callPath({
            workspaceId: workspace.id,
            from,
            to,
            maxDepth,
            limit,
            edgeTypes: edgeTypeList(options.edgeTypes),
          }),
        );
        if (result.unresolved && result.unresolved.length > 0) {
          failQuery(
            options,
            "not_found",
            `No symbol ${result.unresolved.map((name) => `'${name}'`).join(" or ")} in the index. Try 'openez query ${result.unresolved[0]}'.`,
            { unresolved: result.unresolved },
          );
        }
        const exitCode = !result.found
          ? EXIT_CODES.notFound
          : (result.ambiguous?.length ?? 0) > 0
            ? EXIT_CODES.ambiguous
            : EXIT_CODES.ok;
        printResult(options, result, () => formatPath(result, from, to), exitCode);
      },
    );
}
