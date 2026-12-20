// The ignore-file parser lives in core, which also reads `.openezignore` for ranking.
export {
  createIgnoreMatcher,
  lastMatch,
  literalTail,
  loadIgnoreRules,
  parseIgnoreLines,
  pruneGlobsFromIgnoreFile,
  pruneGlobsFromIgnoreText,
  MAX_OPENEZIGNORE_BYTES,
  readOpenezIgnore,
  splitOpenezIgnore,
  type IgnoreRule,
} from "@openez-graph/core";
