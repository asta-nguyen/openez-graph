import fs from "node:fs";
import path from "node:path";

import type { Command } from "commander";

import { createWorkspaceRepository } from "@openez-graph/db";
import { ensureGraphReady, indexWorkspace, resolveMaxFileBytes } from "@openez-graph/indexer";
import { codeContext, createSourceReader, symbolCard } from "@openez-graph/core";

import {
  failQuery,
  otherDefinitionLines,
  positiveInteger,
  printQueryResult,
  queryAction,
  quietly,
  resolveReadWorkspace,
} from "./query-output";

/** `path:start` or `path:start-end` for a symbol location. */
function location(entry: { path?: string; startLine?: number; endLine?: number }): string {
  const span =
    entry.startLine && entry.endLine && entry.endLine !== entry.startLine
      ? `${entry.startLine}-${entry.endLine}`
      : String(entry.startLine ?? "?");
  return `${entry.path ?? "?"}:${span}`;
}

/**
 * Shell versions of the MCP graph tools: `callees` (the callee half of the symbol card),
 * `outline` (code_outline) and `context` (code_context). Like `query` and `callers`, each brings
 * the index up to date first and follows the output rules in query-output.ts.
 */
export function registerGraphCommands(program: Command): void {
  // ── openez callees <symbol> ──

  program
    .command("callees")
    .description("List the symbols a symbol calls, with where each is defined (name or path#name)")
    .argument("<symbol>", "symbol name, qualified name (Class.method), path#name or path:line")
    .option("-p, --path <path>", "project directory (default: current directory)")
    .option("-l, --limit <number>", "most callees to list (max 200)", "200")
    .option("-j, --json", "print JSON")
    .option("-v, --verbose", "show indexing logs")
    .action(
      queryAction(async (symbol: string, options) => {
        const limit = Math.min(200, positiveInteger(options.limit, "--limit", options));
        const workspace = await resolveReadWorkspace(options.path, options);
        const card = await quietly(Boolean(options.verbose), async () => {
          await indexWorkspace({ workspaceId: workspace.id, mode: "incremental" });
          await ensureGraphReady(workspace.id);
          return symbolCard({
            workspaceId: workspace.id,
            reference: symbol,
            maxTokens: 0,
            listLimit: limit,
            readLines: createSourceReader(workspace.rootPath, await resolveMaxFileBytes()),
          });
        });
        if (!card) {
          failQuery(
            options,
            "not_found",
            `No symbol '${symbol}' in the index. Try 'openez query ${symbol}'.`,
            { symbol },
          );
        }
        const callees = card.callees.map((callee) => ({
          label: callee.label,
          path: callee.path,
          startLine: callee.startLine,
          endLine: callee.endLine,
        }));
        const ambiguous = card.otherDefinitions.length > 0;
        printQueryResult(
          options,
          {
            symbol: card.symbol.label,
            definition: card.definition,
            total: card.totalCallees,
            callees,
            ...(ambiguous
              ? {
                  ambiguous: true,
                  definitionCount: card.definitionCount,
                  otherDefinitions: card.otherDefinitions,
                }
              : {}),
          },
          () => {
            const shown =
              callees.length < card.totalCallees
                ? `${callees.length} of ${card.totalCallees}`
                : `${card.totalCallees}`;
            const lines = [
              `${card.symbol.label} (${card.definition.path}:${card.definition.startLine ?? "?"}): calls ${shown} symbol${card.totalCallees === 1 ? "" : "s"}`,
              ...callees.map((callee) => `${location(callee)} ${callee.label}`),
            ];
            if (ambiguous) {
              lines.push(
                "",
                ...otherDefinitionLines(symbol, card.definitionCount, card.otherDefinitions),
              );
            }
            return lines.join("\n");
          },
          { ambiguous },
        );
      }),
    );

  // ── openez outline <file> ──

  program
    .command("outline")
    .description(
      "Outline one file like the code_outline MCP tool: functions, classes and exports with line numbers",
    )
    .argument("<file>", "file path, relative to the current directory or the project root")
    .option("-p, --path <path>", "project directory (default: the file's project)")
    .option("-j, --json", "print JSON")
    .option("-v, --verbose", "show indexing logs")
    .action(
      queryAction(async (file: string, options) => {
        // A file that exists here is looked up by its path inside the project, so the command
        // works from any subdirectory. Anything else is passed on as written: a path from the
        // project root, or a unique path suffix.
        const onDisk = path.resolve(file);
        const exists = fs.existsSync(onDisk) && fs.statSync(onDisk).isFile();
        const workspace = await resolveReadWorkspace(
          options.path ?? (exists ? path.dirname(onDisk) : undefined),
          options,
        );
        let reference = file;
        if (exists) {
          const relative = path.relative(
            fs.realpathSync(workspace.rootPath),
            fs.realpathSync(onDisk),
          );
          if (relative && !relative.startsWith("..") && !path.isAbsolute(relative)) {
            reference = relative.split(path.sep).join("/");
          }
        }
        const outline = await quietly(Boolean(options.verbose), async () => {
          await indexWorkspace({ workspaceId: workspace.id, mode: "incremental" });
          return createWorkspaceRepository(workspace.rootPath).getFileOutline(reference);
        });
        if (!outline) {
          failQuery(
            options,
            "not_found",
            `File not found in the index: '${file}'. Check the path, or that the file is not ignored.`,
            { path: file },
          );
        }
        printQueryResult(options, outline, outline.outlineText);
      }),
    );

  // ── openez context <symbolOrPath> ──

  program
    .command("context")
    .description(
      "Graph context like the code_context MCP tool: a symbol's definition, callers, callees, related files and chunks (or a file's)",
    )
    .argument("<symbolOrPath>", "symbol name, qualified name, path#name, path:line or file path")
    .option("-p, --path <path>", "project directory (default: current directory)")
    .option("--hops <number>", "graph hops for related files and chunks", "1")
    .option("-l, --limit <number>", "most records to return (max 200)", "50")
    .option("-t, --max-tokens <number>", "token budget for the JSON result", "4000")
    .option("-j, --json", "print the full result as JSON (with source snippets)")
    .option("-v, --verbose", "show indexing logs")
    .action(
      queryAction(async (reference: string, options) => {
        const hops = positiveInteger(options.hops, "--hops", options);
        const limit = Math.min(200, positiveInteger(options.limit, "--limit", options));
        const maxTokens = positiveInteger(options.maxTokens, "--max-tokens", options);
        const workspace = await resolveReadWorkspace(options.path, options);
        const result = await quietly(Boolean(options.verbose), async () => {
          await indexWorkspace({ workspaceId: workspace.id, mode: "incremental" });
          await ensureGraphReady(workspace.id);
          return codeContext({
            workspaceId: workspace.id,
            symbolOrPath: reference,
            hops,
            limit,
            maxTokens,
          });
        });
        if (!result.symbol && result.files.length === 0 && result.relatedChunks.length === 0) {
          failQuery(
            options,
            "not_found",
            `No symbol or file '${reference}' in the index. Try 'openez query ${reference}'.`,
            { symbolOrPath: reference },
          );
        }
        const others = result.otherDefinitions ?? [];
        const ambiguous = others.length > 0;
        printQueryResult(
          options,
          ambiguous ? { ...result, ambiguous: true } : result,
          () => {
            const lines: string[] = [];
            if (result.symbol)
              lines.push(`[symbol: ${result.symbol.label} | ${location(result.symbol)}]`);
            else lines.push(`[${reference}]`);
            const list = (
              title: string,
              entries: Array<{
                label: string;
                path?: string;
                startLine?: number;
                endLine?: number;
              }>,
              total?: number,
            ) => {
              if (entries.length === 0) return;
              const count =
                total !== undefined && total > entries.length
                  ? `${entries.length} of ${total}`
                  : `${entries.length}`;
              lines.push(`${title} (${count}):`);
              for (const entry of entries) lines.push(`- ${location(entry)} ${entry.label}`);
            };
            if (result.symbol && (result.totalCallers ?? result.callers.length) === 0) {
              lines.push("Callers: none found in the index.");
            }
            list("Callers", result.callers, result.totalCallers);
            list("Calls", result.callees, result.totalCallees);
            list("Extends or implements", result.supertypes ?? []);
            list("Extended or implemented by", result.subtypes ?? []);
            if (result.files.length > 0) {
              lines.push(`Related files (${result.files.length}):`);
              for (const entry of result.files) lines.push(`- ${entry.path}`);
            }
            if (result.relatedChunks.length > 0) {
              lines.push(`Related chunks (${result.relatedChunks.length}):`);
              for (const chunk of result.relatedChunks) {
                lines.push(`- ${location(chunk)}${chunk.heading ? ` ${chunk.heading}` : ""}`);
              }
            }
            if (ambiguous) {
              lines.push(
                "",
                ...otherDefinitionLines(
                  reference,
                  result.definitionCount ?? others.length + 1,
                  others,
                ),
              );
            }
            // Single-quoted so the hint is safe to paste into a shell.
            const quoted = `'${reference.replace(/'/g, "'\\''")}'`;
            lines.push("", `Source snippets: openez context ${quoted} --json`);
            return lines.join("\n");
          },
          { ambiguous },
        );
      }),
    );
}
