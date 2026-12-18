import { exactTokenCounter } from "@openez-graph/core";

import { makeFallbackChunks, TEXT_LANGUAGES } from "../languages";
import type { CodeParser, ParseInput, ParsedDocument } from "./types";

/**
 * Markup, templates, project files and scripts with no grammar here
 * (`.html`, `.vue`, `.razor`, `.xaml`, `.csproj`, `.xml`, `.proto`, `.sh`,
 * `Dockerfile`, …): searchable text in windows of lines, each with its line
 * numbers. No symbols, imports or calls.
 */
export class TextParser implements CodeParser {
  readonly name = "text";

  // `kind` too: an unmapped extension such as `notes.shell` gets language `shell` from its
  // extension but kind `text`, and keeps the plain fallback.
  canParse(_path: string, language: string | null, kind: string): boolean {
    return kind === "code" && language !== null && TEXT_LANGUAGES.has(language);
  }

  parse(input: ParseInput, language: string | null): ParsedDocument {
    const counter = input.counter ?? exactTokenCounter;
    const result = makeFallbackChunks(input.content, input.content.split("\n"), counter);
    for (const chunk of result.chunks) {
      if (language) chunk.metadata = { ...chunk.metadata, language };
    }
    return {
      parser: this.name,
      language,
      kind: "code",
      chunks: result.chunks,
      importPaths: [],
      wikilinks: [],
      definedSymbols: [],
      calledIdentifiers: [],
      callExpressions: [],
    };
  }
}
