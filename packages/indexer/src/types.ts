export interface IndexedChunk {
  heading?: string;
  content: string;
  tokenCount: number;
  contentHash: string;
  metadata: Record<string, unknown>;
  symbolName?: string;
  symbolType?: string;
}

export interface IndexedDocument {
  kind: "markdown" | "code" | "text" | "session";
  language: string | null;
  chunks: IndexedChunk[];
  importPaths: string[];
  wikilinks: string[];
}

export interface FileToIndex {
  relativePath: string;
  absolutePath: string;
  sizeBytes: number;
  mtimeMs: number;
}

export interface IndexWorkspaceSummary {
  workspaceId: string;
  filesScanned: number;
  filesUpdated: number;
  chunksWritten: number;
  embeddingsWritten: number;
  embeddingFailures: number;
  /** Size limit in bytes used for this run (`index.max_file_bytes`, default 4 MB). */
  maxFileBytes: number;
  /** Size limit applied to source code files: the lower of `index.max_code_file_bytes`
   *  (default 2 MB) and `index.max_file_bytes`. */
  maxCodeFileBytes: number;
  /** Files left out because they are larger than their limit, sorted by path. */
  skippedLargeFiles: Array<{ path: string; bytes: number; limit: number }>;
}
