import { exactTokenCounter } from "@openez-graph/core";

import { makeFallbackChunks, TEXT_LANGUAGES } from "../languages";
import { angularTemplateReferences } from "./angular-template";
import type { CodeParser, ParseInput, ParsedDocument } from "./types";

/**
 * Markup, templates, project files and scripts with no grammar here
 * (`.html`, `.razor`, `.xaml`, `.csproj`, `.xml`, `.proto`, `.sh`,
 * `Dockerfile`, …): searchable text in windows of lines, each with its line
 * numbers. No symbols or imports; HTML keeps the references an Angular
 * template makes, in case a component uses it as its `templateUrl`.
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
    // An HTML file may be an Angular component's `templateUrl`: keep its
    // member calls and custom element tags. The graph links them only when a
    // component names this file; otherwise they are dropped.
    const callExpressions =
      language === "html"
        ? angularTemplateReferences(input.content).map((reference) => ({
            callerName: "",
            calleeName: reference.kind === "tag" ? `<${reference.name}>` : reference.name,
            start: reference.start,
          }))
        : [];
    return {
      parser: this.name,
      language,
      kind: "code",
      chunks: result.chunks,
      importPaths: [],
      wikilinks: [],
      definedSymbols: [],
      calledIdentifiers: [...new Set(callExpressions.map((call) => call.calleeName))],
      callExpressions,
    };
  }
}
