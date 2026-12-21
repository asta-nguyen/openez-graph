export interface QuerySource {
  path: string;
  startLine?: number;
  endLine?: number;
  score: number;
  reason: string;
  /** Matched a `~` line in .openezignore: ranked after every other source. */
  lowered?: boolean;
}

export interface CodeQueryResult {
  answerContext: string;
  sources: QuerySource[];
  metrics: {
    retrievalTokens: number;
    selectedFullFileTokens: number;
    estimatedTokensSaved: number;
    candidateFiles: number;
    selectedFiles: number;
    /** `not-measured`: the caller did not ask for the savings, so both counts are 0. */
    method: "selected-full-files-minus-retrieval-payload" | "not-measured";
  };
  /** Result files that changed on disk after they were indexed. */
  staleFiles?: Array<{ path: string; state: "changed" | "deleted" }>;
  /** Present when the query named a symbol the graph knows. */
  symbol?: {
    label: string;
    path: string;
    startLine?: number;
    endLine?: number;
    totalCallers: number;
    totalCallees: number;
    /** `lines` lists every call site when one caller (top-level code) calls more than once.
     *  `overloads`: the call's argument count fits this many overloads of the
     *  symbol (Java, C#, C++), so it may reach another one of them instead. */
    callers: Array<{
      label: string;
      path?: string;
      line?: number;
      lines?: number[];
      overloads?: number;
    }>;
    callees: Array<{ label: string; path?: string; line?: number }>;
    supertypes?: Array<{
      label: string;
      path?: string;
      line?: number;
      relation: InheritanceRelation;
    }>;
    subtypes?: Array<{
      label: string;
      path?: string;
      line?: number;
      relation: InheritanceRelation;
    }>;
  };
}

/** @deprecated Use CodeQueryResult. */
export type MemoryQueryResult = CodeQueryResult;

export interface RecalledMemory {
  id: string;
  title: string;
  content: string;
  tags: string[];
  source: string;
  supersedesId: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface MemoryRecallResult {
  memories: RecalledMemory[];
}

export interface CodeSymbolContext {
  symbol: string;
  label: string;
  path?: string;
  startLine?: number;
  endLine?: number;
  snippet?: string;
  /** "module" when the caller is a file's top-level code (statements outside
   *  any function, test callbacks); `label` is then "top-level code". */
  scope?: "module";
  /** Callers only: the call's argument count fits this many overloads of the
   *  symbol (Java, C#, C++), so it may reach another one of them instead. */
  overloads?: number;
}

export type InheritanceRelation = "extends" | "implements";

export interface CodeContextResult {
  symbol?: CodeSymbolContext;
  files: Array<{ path: string }>;
  callers: CodeSymbolContext[];
  callees: CodeSymbolContext[];
  /** Uncapped number of callers / callees of `symbol` in the graph. */
  totalCallers?: number;
  totalCallees?: number;
  /** Other symbols with the same name (for a bare name with no exact match, other
   *  members with that name), in the order `symbol` was picked: files not lowered by `~` lines in
   *  .openezignore first, then non-test files, then most callers, then path. At most 20. Ask again with `path#symbol` or `path:line`. */
  otherDefinitions?: Array<{ label?: string; path?: string; startLine?: number; endLine?: number }>;
  /** How many symbols the reference matched, `symbol` included. Absent when only one matches. */
  definitionCount?: number;
  /** What `symbol` extends or implements (classes and interfaces). */
  supertypes?: Array<CodeSymbolContext & { relation: InheritanceRelation }>;
  /** Classes and interfaces that extend or implement `symbol`. */
  subtypes?: Array<CodeSymbolContext & { relation: InheritanceRelation }>;
  relatedChunks: Array<{
    path: string;
    startLine?: number;
    endLine?: number;
    heading?: string;
    snippet: string;
  }>;
}

export interface GraphNeighborResult {
  nodes: Array<{
    id: string;
    type: string;
    label: string;
    path?: string;
    startLine?: number;
    endLine?: number;
  }>;
  edges: Array<{
    from: string;
    to: string;
    type: string;
    weight?: number;
  }>;
}
