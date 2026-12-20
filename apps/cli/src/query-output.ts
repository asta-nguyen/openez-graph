import fs from "node:fs";
import path from "node:path";

import { findRegisteredWorkspace } from "@openez-graph/db";

/**
 * Shared output and exit-code rules for the read-only query commands (`query`, `callers`,
 * `callees`, `outline`, `context`, and any graph query added later). They are the shell
 * fallback for agents and subagents without the MCP tools, so a script must be able to tell
 * the outcomes apart without parsing text:
 *
 * - `--json` prints exactly one JSON document on stdout, for errors too.
 * - Without `--json`, the answer goes to stdout and errors to stderr.
 * - The exit code says what happened (see {@link EXIT_CODES}).
 */
export const EXIT_CODES = {
  /** The answer was printed. */
  ok: 0,
  /** A bad argument, no workspace, or another failure. */
  error: 1,
  /** No symbol, file or result matches the request. */
  notFound: 2,
  /** Several symbols match: the best match was printed, and the others are listed. */
  ambiguous: 3,
} as const;

export type QueryFailure = "error" | "no_workspace" | "not_found";

const FAILURE_EXIT: Record<QueryFailure, number> = {
  error: EXIT_CODES.error,
  no_workspace: EXIT_CODES.error,
  not_found: EXIT_CODES.notFound,
};

/** Options every query command accepts. */
export interface QueryOutputOptions {
  json?: boolean;
}

/**
 * Prints the failure and exits. With `--json` it prints `{ "error": { code, message, ... } }`
 * on stdout, so stdout always parses; otherwise `message` goes to stderr.
 */
export function failQuery(
  options: QueryOutputOptions,
  code: QueryFailure,
  message: string,
  details: Record<string, unknown> = {},
): never {
  // Written synchronously: process.exit can drop output still queued for a pipe.
  if (options.json) {
    fs.writeSync(1, `${JSON.stringify({ error: { code, message, ...details } }, null, 2)}\n`);
  } else {
    fs.writeSync(2, `${message}\n`);
  }
  process.exit(FAILURE_EXIT[code]);
}

/**
 * Prints a successful answer: `data` as JSON with `--json`, else `text`. An ambiguous answer
 * (several symbols matched) still prints, and sets exit code 3. The process is left to exit on
 * its own, so a long answer is never cut off.
 */
export function printQueryResult(
  options: QueryOutputOptions,
  data: unknown,
  text: string | (() => string),
  { ambiguous = false }: { ambiguous?: boolean } = {},
): void {
  console.log(
    options.json ? JSON.stringify(data, null, 2) : typeof text === "function" ? text() : text,
  );
  if (ambiguous) process.exitCode = EXIT_CODES.ambiguous;
}

/** Parses a positive whole number option, or fails with exit code 1. */
export function positiveInteger(
  value: string,
  flag: string,
  options: QueryOutputOptions = {},
): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    failQuery(options, "error", `Error: ${flag} must be a positive integer, got '${value}'`);
  }
  return parsed;
}

/** The workspace that holds `targetPath` (or the current directory), or exit with a hint. */
export async function resolveReadWorkspace(targetPath?: string, options: QueryOutputOptions = {}) {
  const start = path.resolve(targetPath ?? process.cwd());
  const workspace = await findRegisteredWorkspace(start);
  if (!workspace) {
    failQuery(
      options,
      "no_workspace",
      `Error: ${start} is not in an OpenEZ workspace. Run 'openez init' there, or use grep instead.`,
      { path: start },
    );
  }
  return workspace;
}

/** Runs `work` with indexing and retrieval progress logs muted unless `verbose`. */
export async function quietly<T>(verbose: boolean, work: () => Promise<T>): Promise<T> {
  if (verbose) return work();
  const write = process.stderr.write.bind(process.stderr);
  const error = console.error;
  process.stderr.write = (() => true) as typeof process.stderr.write;
  console.error = () => {};
  try {
    return await work();
  } finally {
    process.stderr.write = write;
    console.error = error;
  }
}

/** One other symbol a reference matched, as code_context and the symbol card list them. */
export interface OtherDefinition {
  label?: string;
  path?: string;
  startLine?: number;
  endLine?: number;
}

/**
 * Text lines that list the other symbols an ambiguous reference matched, so the one shown is
 * never taken for the only one. Empty when the reference matched one symbol.
 */
export function otherDefinitionLines(
  reference: string,
  definitionCount: number,
  others: OtherDefinition[],
): string[] {
  if (others.length === 0) return [];
  const lines = [
    `${definitionCount} symbols match '${reference}'; the others (pass path:line to pick one):`,
  ];
  for (const other of others) {
    const span =
      other.startLine && other.endLine && other.endLine !== other.startLine
        ? `${other.startLine}-${other.endLine}`
        : String(other.startLine ?? "?");
    lines.push(`${other.path ?? "?"}:${span} ${other.label ?? ""}`.trimEnd());
  }
  if (definitionCount > others.length + 1) {
    lines.push(`… ${definitionCount - others.length - 1} more`);
  }
  return lines;
}
