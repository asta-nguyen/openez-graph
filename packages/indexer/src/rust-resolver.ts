import fs from "node:fs";
import path from "node:path";

import { lastRustCallSegment } from "./languages";

/**
 * Rust crate/module-aware call resolver.
 *
 * Callees keep their qualified path (`crate::util::run`, `helper::tool`,
 * `x.run`, `Self::new`). Resolution walks Cargo crate roots and `mod`
 * declarations — never a global name lookup — and emits a target only when a
 * unique in-crate symbol answers. Glob imports, external crates, ambiguous
 * or shadowed bindings, unknown receivers, and unresolved paths all drop.
 *
 * Module directory rules: `mod.rs`, `lib.rs`, `main.rs` own their directory;
 * any other `foo.rs` owns `foo/`. Both `x.rs` and `x/mod.rs` existing (or
 * neither) leaves the declaration unresolved. Inline `mod x {}` blocks are
 * flat per-file items — they never create a file module.
 */

// ── Public types ──

export interface RustResolverFileInput {
  filePath: string;
  symbols: Array<{
    name: string;
    symbolType: string;
    type: string;
    exported: boolean;
    startLine?: number;
    endLine?: number;
  }>;
  importPaths: string[];
}

export interface RustResolvedTarget {
  filePath: string;
  name: string;
}

export interface RustResolver {
  resolveCall(
    filePath: string,
    callerName: string,
    calleeName: string,
    shadowedLocal?: boolean,
  ): RustResolvedTarget | null;
}

// ── Text blanking ──

/** Blank Rust comments and string literals; line structure preserved. */
function blankRustCode(content: string): string {
  return (
    content
      .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, " "))
      .replace(/\/\/[^\n]*/g, (m) => " ".repeat(m.length))
      .replace(/r(#*)"[\s\S]*?"\1/g, (m) => m.replace(/[^\n]/g, " "))
      .replace(/"(?:\\.|[^"\\])*"/g, (m) => m.replace(/[^\n]/g, " "))
      // A char literal holds one char or escape; `'a` alone is a lifetime.
      .replace(/'(?:\\(?:u\{[0-9a-fA-F]+\}|x[0-9a-fA-F]{2}|.)|[^'\\\n])'/g, (m) =>
        m.replace(/[^\n]/g, " "),
      )
  );
}

// ── Cargo crate discovery ──

interface RustCrate {
  /** Crate root directory (workspace-relative, "" for workspace root). */
  dir: string;
  /** `[package] name` with dashes converted to underscores. */
  packageName: string;
  /** `[lib] path` relative to the crate directory, when set. */
  libPath?: string;
  /** `[package] name`, dashes as underscores (dependency keys use it). */
  cargoPackage?: string;
  /** Dependencies that point at a local crate (a `path`, directly or via the workspace table). */
  dependencies?: Set<string>;
  dependencyTable?: Map<string, CargoDependencySource>;
  workspaceDependencies?: Map<string, CargoDependencySource>;
  libRoot?: RustModule;
  roots: RustModule[];
}

interface RustModule {
  file: string;
  crate: RustCrate;
  parent: RustModule | null;
  /** Declared child modules: name → module (absent = unresolved/none). */
  children: Map<string, RustModule>;
  /** use bindings of the module's file: local name → absolute path targets. */
  bindings: Map<string, Set<string>>;
}

function cargoSection(toml: string, header: string): string | null {
  const match = new RegExp(`^[ \\t]*\\[${header}\\][ \\t]*$`, "m").exec(toml);
  if (!match) return null;
  const rest = toml.slice(match.index + match[0].length);
  const sectionEnd = rest.search(/^[ \t]*\[/m);
  return sectionEnd === -1 ? rest : rest.slice(0, sectionEnd);
}

function cargoValue(section: string | null, key: string): string | null {
  if (!section) return null;
  return new RegExp(`^\\s*${key}\\s*=\\s*"([^"]+)"`, "m").exec(section)?.[1] ?? null;
}

function readCargoPackageName(toml: string): string | null {
  // `[lib] name` renames the crate as other crates `use` it.
  const name =
    cargoValue(cargoSection(toml, "lib"), "name") ??
    cargoValue(cargoSection(toml, "package"), "name");
  return name ? name.replace(/-/g, "_") : null;
}

type CargoDependencySource = "path" | "workspace" | "external";

/**
 * Dependencies from every `[dependencies]`-style table (`[dev-dependencies]`,
 * `[target.'…'.dependencies]`), keyed with dashes as underscores, and where
 * each comes from: a local `path`, the workspace table (`x.workspace = true`),
 * or a registry/git source. With `table`, reads that one table instead
 * (`workspace.dependencies`).
 */
function readCargoDependencies(toml: string, table?: string): Map<string, CargoDependencySource> {
  const deps = new Map<string, CargoDependencySource>();
  const isDepsTable = (name: string) =>
    table ? name === table : /(?:^|\.)(?:dev-|build-)?dependencies$/.test(name);
  let inDeps = false;
  let dottedName: string | null = null;
  for (const line of toml.split("\n")) {
    const header = /^[ \t]*\[([^\]]+)\][ \t]*$/.exec(line);
    if (header) {
      const name = header[1]!.trim();
      inDeps = isDepsTable(name);
      dottedName = null;
      // `[dependencies.foo]` names the dependency in the header.
      const dot = name.lastIndexOf(".");
      if (!inDeps && dot > 0 && isDepsTable(name.slice(0, dot))) {
        dottedName = name.slice(dot + 1).replace(/-/g, "_");
        deps.set(dottedName, "external");
      }
      continue;
    }
    if (dottedName) {
      if (/^[ \t]*path[ \t]*=/.test(line)) deps.set(dottedName, "path");
      else if (/^[ \t]*workspace[ \t]*=[ \t]*true/.test(line)) deps.set(dottedName, "workspace");
      continue;
    }
    if (!inDeps) continue;
    const key = /^[ \t]*([\w-]+)[ \t]*(\.[\w.]+)?[ \t]*=(.*)$/.exec(line);
    if (!key) continue;
    const rest = `${key[2] ?? ""}=${key[3]}`;
    const source: CargoDependencySource =
      /\bpath\s*=/.test(rest) || key[2] === ".path"
        ? "path"
        : /\bworkspace\s*=\s*true/.test(rest) || key[2] === ".workspace"
          ? "workspace"
          : "external";
    deps.set(key[1]!.replace(/-/g, "_"), source);
  }
  return deps;
}

/** `[lib] path = "src/foo.rs"`, relative to the crate directory. */
function readCargoLibPath(toml: string): string | null {
  const libPath = cargoValue(cargoSection(toml, "lib"), "path");
  return libPath ? path.posix.normalize(libPath.replace(/^\.\//, "")) : null;
}

function dirnameRel(file: string): string {
  const dir = path.posix.dirname(file);
  return dir === "." ? "" : dir;
}

/** Directory a module file owns for resolving `mod x;` declarations. */
function moduleOwnedDir(file: string): string {
  const dir = dirnameRel(file);
  const base = path.posix.basename(file);
  if (base === "mod.rs" || base === "lib.rs" || base === "main.rs") return dir;
  return `${dir}/${base.slice(0, -3)}`;
}

// ── Use-tree expansion ──

type UseToken = { kind: "ident" | "sep" | "brace" | "star" | "as"; text: string };

function tokenizeUseTree(text: string): UseToken[] {
  const tokens: UseToken[] = [];
  const re = /(::)|([{},])|(\*)|(\bas\b)|(\w+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    if (m[1]) tokens.push({ kind: "sep", text: m[1] });
    else if (m[2]) tokens.push({ kind: "brace", text: m[2] });
    else if (m[3]) tokens.push({ kind: "star", text: m[3] });
    else if (m[4]) tokens.push({ kind: "as", text: m[4] });
    else tokens.push({ kind: "ident", text: m[5] });
  }
  return tokens;
}

interface UseBinding {
  /** Local name bound in the file. */
  bind: string;
  /** Absolute path the name binds to, e.g. ["crate","util","run"]. */
  path: string[];
}

/**
 * Expand one `use` declaration body into its (local name → path) bindings.
 * `use a::b::{self, c as d, e::{f, g}, *}` → `b`→`a::b`, `d`→`a::b::c`,
 * `f`→`a::b::e::f`, `g`→`a::b::e::g`; `*` contributes nothing.
 */
function expandUseTree(raw: string): UseBinding[] {
  const tokens = tokenizeUseTree(raw);
  const bindings: UseBinding[] = [];
  let pos = 0;

  function peek(): UseToken | undefined {
    return tokens[pos];
  }
  function next(): UseToken | undefined {
    return tokens[pos++];
  }

  /** Parse a path (`a::b::c`) starting at pos; returns segments or null.
   *  `::{`/`::*` continue into a tree — the sep is not consumed here. */
  function parsePath(): string[] | null {
    const segs: string[] = [];
    const first = peek();
    if (!first || first.kind !== "ident") return null;
    segs.push(next()!.text);
    while (peek()?.kind === "sep" && tokens[pos + 1]?.kind === "ident") {
      next();
      segs.push(next()!.text);
    }
    return segs;
  }

  /** Parse a `::{...}` tree at `prefix` and record bindings. */
  function parseGroup(prefix: string[]): boolean {
    // caller already consumed "::" + "{"
    for (;;) {
      const t = peek();
      if (!t) return false;
      if (t.kind === "brace" && t.text === "}") {
        next();
        return true;
      }
      if (t.kind === "brace" && t.text === ",") {
        next();
        continue;
      }
      if (t.kind === "star") {
        next(); // glob binds nothing
        continue;
      }
      if (t.kind !== "ident") return false;
      if (t.text === "self") {
        next();
        // `self` inside a group binds the parent path's last segment.
        const parentName = prefix[prefix.length - 1];
        if (parentName) bindings.push({ bind: parentName, path: [...prefix] });
        continue;
      }
      const itemPath = [...prefix, next()!.text];
      while (peek()?.kind === "sep" && tokens[pos + 1]?.kind === "ident") {
        next();
        itemPath.push(next()!.text);
      }
      if (peek()?.kind === "as") {
        next();
        const alias = peek();
        if (!alias || alias.kind !== "ident") return false;
        bindings.push({ bind: next()!.text, path: itemPath });
      } else if (peek()?.kind === "sep") {
        next();
        const brace = peek();
        if (brace?.kind === "brace" && brace.text === "{") {
          next();
          if (!parseGroup(itemPath)) return false;
        } else if (brace?.kind === "star") {
          next(); // `a::b::*` — glob binds nothing
        } else {
          return false;
        }
      } else {
        bindings.push({ bind: itemPath[itemPath.length - 1], path: itemPath });
      }
    }
  }

  const head = parsePath();
  if (!head) return [];
  if (peek()?.kind === "as") {
    next();
    const alias = peek();
    if (!alias || alias.kind !== "ident") return [];
    bindings.push({ bind: next()!.text, path: head });
    return bindings;
  }
  if (peek()?.kind === "sep") {
    next();
    const brace = peek();
    if (brace?.kind === "brace" && brace.text === "{") {
      next();
      if (!parseGroup(head)) return bindings;
      return bindings;
    }
    if (brace?.kind === "star") {
      // `use a::*` binds nothing.
      return bindings;
    }
    // `use a::b` continues as a longer path — the path parser already
    // consumed it fully, so reaching here means only `::{` or `::*`.
    return bindings;
  }
  // `use a::b;` — bind the last segment.
  const last = head[head.length - 1];
  if (last) bindings.push({ bind: last, path: head });
  return bindings;
}

/** Collect a file's use bindings: local name → set of distinct paths. */
/**
 * Method names too common to place by name alone: std traits and
 * collection/IO methods many types define. A receiver call with one of these
 * only resolves through the caller's own type.
 */
const RUST_COMMON_METHODS = new Set([
  "new",
  "default",
  "clone",
  "into",
  "from",
  "build",
  "update",
  "read",
  "write",
  "push",
  "insert",
  "remove",
  "contains",
  "iter",
  "next",
  "len",
  "is_empty",
  "unwrap",
  "expect",
  "parse",
  "spawn",
  "send",
  "recv",
  "close",
  "flush",
  "lock",
  "load",
  "store",
  "get_mut",
  "as_ref",
  "as_mut",
  "to_string",
  "to_owned",
  "into_iter",
  "map_err",
  "and_then",
  "with_capacity",
  "extend",
  "drain",
  "retain",
  "clear",
  "take",
  "replace",
  "entry",
  "finish",
  "run",
  "init",
  "start",
  "stop",
  "reset",
  "apply",
  "call",
  "handle",
  "render",
  "notify",
  "emit",
  "show",
  "hide",
  "focus",
  "open",
  "save",
  "poll",
  "drop",
  "hash",
  "cmp",
  "partial_cmp",
  "eq",
  "fmt",
  "deref",
  "deref_mut",
  "index",
  "name",
  "path",
  "kind",
  "value",
  "text",
  "title",
  "label",
  "size",
  "width",
  "height",
  "color",
  "id",
  "key",
  "data",
  "state",
  "context",
  "cx",
]);

/** Prefixes std and common crates use for conversions and combinators. */
const RUST_STD_METHOD_PREFIX =
  /^(?:as|to|into|is|try|unwrap|map|ok|and|or|checked|saturating|wrapping|overflowing|filter|flat|sort|split|starts|ends|strip|push|extend|retain|get|max|min|last|first|chunks|windows|char|trim|iter|par|step|find|take|skip|then)_/;

/** Multi-word std, futures and anyhow methods the prefixes above miss. */
const RUST_STD_METHODS = new Set([
  "read_to_string",
  "read_to_end",
  "read_line",
  "read_dir",
  "read_exact",
  "write_all",
  "write_fmt",
  "write_str",
  "from_str",
  "from_utf8",
  "from_utf8_lossy",
  "from_iter",
  "file_name",
  "file_stem",
  "with_context",
  "with_extension",
  "with_file_name",
  "binary_search",
  "binary_search_by",
  "dedup_by_key",
  "for_each",
  "send_blocking",
  "block_on",
  "spawn_local",
  "poll_next",
  "now_or_never",
  "boxed_local",
  "join_all",
  "copy_from_slice",
  "clone_from",
  "len_utf8",
  "len_utf16",
  "with_capacity",
]);

/**
 * A receiver call (`x.m()`) with a receiver of unknown type resolves by name
 * only when the name is long and specific: snake_case with two or more words,
 * not a std-style conversion or combinator (`as_bytes`, `unwrap_or`, ...).
 * One-word names (`trim`, `detach`, `flatten`) often belong to std or a
 * dependency even when the workspace defines one of its own.
 */
function isDistinctiveMethodName(method: string): boolean {
  if (method.length < 8 || !method.includes("_")) return false;
  if (RUST_COMMON_METHODS.has(method) || RUST_STD_METHODS.has(method)) return false;
  return !RUST_STD_METHOD_PREFIX.test(method);
}

function collectBindings(importPaths: string[]): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>();
  for (const raw of importPaths) {
    for (const { bind, path } of expandUseTree(raw)) {
      const key = path.join("::");
      const set = out.get(bind) ?? new Set<string>();
      set.add(key);
      out.set(bind, set);
    }
  }
  return out;
}

// ── Module tree construction ──

const MOD_DECL_REGEX = /^(?:pub(?:\([^)]*\))?\s+)?mod\s+(\w+)\s*;/;

/**
 * Names declared `mod x;` at brace depth 0 of a file (comments and strings
 * blanked). Over-blanked decls simply go missing — a conservative drop.
 */
function topLevelModDecls(content: string): string[] {
  const lines = blankRustCode(content).split("\n");
  const names: string[] = [];
  let depth = 0;
  for (const line of lines) {
    if (depth === 0) {
      const m = MOD_DECL_REGEX.exec(line.trim());
      if (m) names.push(m[1]);
    }
    for (const ch of line) {
      if (ch === "{") depth++;
      else if (ch === "}") depth = Math.max(0, depth - 1);
    }
  }
  return names;
}

const DEFAULT_ROOT_PATTERNS = [
  /^src\/lib\.rs$/,
  /^src\/main\.rs$/,
  /^src\/bin\/[^/]+\.rs$/,
  /^src\/bin\/[^/]+\/main\.rs$/,
];

// ── Path resolution ──

type PathPosition =
  | { kind: "module"; module: RustModule }
  | { kind: "item"; file: string; name: string };

const MAX_FORWARD_HOPS = 3;

interface StructFields {
  file: string;
  /** Field name → declared type text (a name declared twice is left out). */
  types: Map<string, string>;
  /** The struct's own generic parameter names. */
  generics: Set<string>;
}

/** Methods a smart pointer answers itself (`rc.clone()` is `Rc::clone`). */
const RUST_WRAPPER_METHODS = new Set([
  "clone",
  "as_ref",
  "as_mut",
  "as_ptr",
  "borrow",
  "borrow_mut",
  "deref",
  "deref_mut",
  "downcast",
  "downgrade",
  "drop",
  "eq",
  "ne",
  "cmp",
  "partial_cmp",
  "fmt",
  "hash",
  "into",
  "into_inner",
  "into_raw",
  "leak",
  "get_mut",
  "make_mut",
  "ptr_eq",
  "strong_count",
  "weak_count",
  "to_owned",
  "try_unwrap",
]);

/** Split `text` at top-level commas (outside `<>`, `()`, `[]`, `{}`). */
function splitTopLevel(text: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === "-" && text[i + 1] === ">") {
      i++;
      continue;
    }
    if (c === "<" || c === "(" || c === "[" || c === "{") depth++;
    else if (c === ">" || c === ")" || c === "]" || c === "}") depth--;
    else if (c === "," && depth === 0) {
      parts.push(text.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(text.slice(start));
  return parts;
}

/** Index of the bracket closing the one at `open`, or -1. */
function matchingClose(text: string, open: number): number {
  const opener = text[open];
  const closer = opener === "<" ? ">" : opener === "{" ? "}" : ")";
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    if (text[i] === "-" && text[i + 1] === ">") {
      i++;
      continue;
    }
    if (text[i] === opener) depth++;
    else if (text[i] === closer && --depth === 0) return i;
  }
  return -1;
}

/** Named fields of `struct name<…> { … }` in blanked struct text. */
function parseStructFields(
  text: string,
  name: string,
): { types: Map<string, string>; generics: Set<string> } | null {
  const head = new RegExp(String.raw`\bstruct\s+${name}\b`).exec(text);
  if (!head) return null;
  let i = head.index + head[0].length;
  while (/\s/.test(text[i] ?? "")) i++;
  const generics = new Set<string>();
  if (text[i] === "<") {
    const close = matchingClose(text, i);
    if (close < 0) return null;
    for (const param of splitTopLevel(text.slice(i + 1, close))) {
      const m = /^\s*(?:const\s+)?([A-Za-z_]\w*)/.exec(param);
      if (m) generics.add(m[1]!);
    }
    i = close + 1;
  }
  const open = text.indexOf("{", i);
  // A tuple or unit struct has no named fields.
  if (open < 0 || /[;(]/.test(text.slice(i, open))) return null;
  const close = matchingClose(text, open);
  if (close < 0) return null;
  const types = new Map<string, string>();
  const seen = new Set<string>();
  for (const raw of splitTopLevel(text.slice(open + 1, close))) {
    const entry = raw
      .replace(/#!?\[[^\]]*\]/g, " ")
      .trim()
      .replace(/^pub\b\s*(?:\([^)]*\))?/, "")
      .trim();
    const m = /^([A-Za-z_]\w*)\s*:\s*([\s\S]+)$/.exec(entry);
    if (!m) continue;
    const field = m[1]!;
    if (seen.has(field)) types.delete(field);
    else types.set(field, m[2]!.replace(/\s+/g, " ").trim());
    seen.add(field);
  }
  return { types, generics };
}

/**
 * A field type whose methods are certain: a type path (`Store`,
 * `crate::store::Store`), a reference to one, or `Box`/`Rc`/`Arc` of one.
 * Generic types and the struct's own type parameters give nothing.
 */
function plainFieldType(
  declared: string,
  generics: Set<string>,
): { path: string; wrapped: boolean } | null {
  let text = declared.replace(/^&\s*(?:'\w+\s*)?(?:mut\s+)?/, "").replace(/\s+/g, "");
  if (text.startsWith("&")) return null;
  let wrapped = false;
  const wrapper = /^(?:(?:std|alloc)::(?:boxed|rc|sync)::)?(?:Box|Rc|Arc)<(.+)>$/.exec(text);
  if (wrapper) {
    text = wrapper[1]!;
    wrapped = true;
  }
  if (!/^(?:\w+::)*[A-Z]\w*$/.test(text)) return null;
  const segs = text.split("::");
  if (segs.length === 1 && generics.has(text)) return null;
  if (segs[0] === "Self") return null;
  return { path: text, wrapped };
}

export function createRustResolver(
  rustFiles: RustResolverFileInput[],
  allFilePaths: string[],
  rootPath: string,
): RustResolver {
  const fileSet = new Set(allFilePaths);
  const contentCache = new Map<string, string | null>();
  const readContent = (rel: string): string | null => {
    const cached = contentCache.get(rel);
    if (cached !== undefined) return cached;
    let text: string | null = null;
    try {
      text = fs.readFileSync(path.join(rootPath, rel), "utf8");
    } catch {
      /* file may be gone */
    }
    contentCache.set(rel, text);
    return text;
  };

  // Items per file: label → count by kind bucket.
  const itemIndex = new Map<string, Map<string, { total: number; functions: number }>>();
  const fileBindings = new Map<string, Map<string, Set<string>>>();
  for (const file of rustFiles) {
    const items = new Map<string, { total: number; functions: number }>();
    for (const sym of file.symbols) {
      const entry = items.get(sym.name) ?? { total: 0, functions: 0 };
      entry.total++;
      if (sym.symbolType === "function") entry.functions++;
      items.set(sym.name, entry);
    }
    itemIndex.set(file.filePath, items);
    fileBindings.set(file.filePath, collectBindings(file.importPaths));
  }

  // Crate discovery: directories holding Cargo.toml.
  const crates: RustCrate[] = [];
  for (const file of fileSet) {
    if (path.posix.basename(file) !== "Cargo.toml") continue;
    const dir = dirnameRel(file);
    const toml = readContent(file);
    crates.push({
      dir,
      packageName: toml ? (readCargoPackageName(toml) ?? "") : "",
      libPath: (toml && readCargoLibPath(toml)) || undefined,
      cargoPackage: toml
        ? cargoValue(cargoSection(toml, "package"), "name")?.replace(/-/g, "_")
        : undefined,
      dependencyTable: toml ? readCargoDependencies(toml) : undefined,
      workspaceDependencies: toml
        ? readCargoDependencies(toml, "workspace.dependencies")
        : undefined,
      roots: [],
    });
  }
  crates.sort((a, b) => b.dir.length - a.dir.length); // longest dir first

  // Local dependencies: a `path` entry, or `x.workspace = true` where the
  // workspace table gives `x` a path. A git or registry crate that shares a
  // workspace crate's name (a vendored stub, a test fixture) stays external.
  const workspacePathDeps = new Set<string>();
  for (const crate of crates) {
    for (const [name, source] of crate.workspaceDependencies ?? []) {
      if (source === "path") workspacePathDeps.add(name);
    }
  }
  for (const crate of crates) {
    if (!crate.dependencyTable) continue;
    crate.dependencies = new Set(
      [...crate.dependencyTable]
        .filter(
          ([name, source]) =>
            source === "path" || (source === "workspace" && workspacePathDeps.has(name)),
        )
        .map(([name]) => name),
    );
  }

  const crateForFile = new Map<string, RustCrate>();
  for (const file of rustFiles) {
    const crate = crates.find(
      (c) => c.dir === "" || file.filePath === c.dir || file.filePath.startsWith(`${c.dir}/`),
    );
    if (crate) crateForFile.set(file.filePath, crate);
  }

  // Modules a file claims: a file reachable as a module under >1 root or >1
  // declaration is ambiguous for self/super/crate purposes.
  const modulesByFile = new Map<string, RustModule[]>();

  function attachModule(crate: RustCrate, file: string, parent: RustModule | null): RustModule {
    const mod: RustModule = {
      file,
      crate,
      parent,
      children: new Map(),
      bindings: fileBindings.get(file) ?? new Map(),
    };
    const list = modulesByFile.get(file) ?? [];
    list.push(mod);
    modulesByFile.set(file, list);
    return mod;
  }

  function moduleForFile(file: string): RustModule | null {
    const list = modulesByFile.get(file);
    return list && list.length === 1 ? list[0] : null;
  }

  // Build module trees per crate root via mod declarations.
  for (const file of rustFiles) {
    const crate = crateForFile.get(file.filePath);
    if (!crate) continue;
    const rel = file.filePath.startsWith(`${crate.dir}/`)
      ? file.filePath.slice(crate.dir.length + 1)
      : file.filePath;
    const isLib = crate.libPath ? rel === crate.libPath : rel === "src/lib.rs";
    if (!isLib && !DEFAULT_ROOT_PATTERNS.some((re) => re.test(rel))) continue;
    const mod = attachModule(crate, file.filePath, null);
    if (isLib) crate.libRoot = mod;
    crate.roots.push(mod);
  }

  // Workspace crates by library name; a name two crates share stays out.
  const cratesByName = new Map<string, RustCrate>();
  const sharedCrateNames = new Set<string>();
  for (const crate of crates) {
    if (!crate.packageName || !crate.libRoot) continue;
    if (cratesByName.has(crate.packageName)) sharedCrateNames.add(crate.packageName);
    cratesByName.set(crate.packageName, crate);
  }
  for (const name of sharedCrateNames) cratesByName.delete(name);

  // Fallback indexes for calls the module rules cannot place: method names
  // (`T::m` → `m`), `T::m` labels, and free functions per crate.
  const methodsByName = new Map<string, RustResolvedTarget[]>();
  const labelTargets = new Map<string, RustResolvedTarget[]>();
  const freeFunctionsByCrate = new Map<RustCrate, Map<string, RustResolvedTarget[]>>();
  const globImportFiles = new Set<string>();
  for (const file of rustFiles) {
    if (file.importPaths.some((raw) => /\*\s*\}?\s*;?\s*$/.test(raw) || raw.includes("*"))) {
      globImportFiles.add(file.filePath);
    }
    for (const sym of file.symbols) {
      const target = { filePath: file.filePath, name: sym.name };
      const separator = sym.name.lastIndexOf("::");
      if (separator > 0) {
        // Any member (function or not) counts, so a name that a trait or
        // another type also declares stays ambiguous.
        const member = sym.name.slice(separator + 2);
        const list = methodsByName.get(member) ?? [];
        list.push(target);
        methodsByName.set(member, list);
        const labels = labelTargets.get(sym.name) ?? [];
        labels.push(target);
        labelTargets.set(sym.name, labels);
      } else if (sym.symbolType === "function") {
        const crate = crateForFile.get(file.filePath);
        if (!crate) continue;
        const byName = freeFunctionsByCrate.get(crate) ?? new Map<string, RustResolvedTarget[]>();
        const list = byName.get(sym.name) ?? [];
        list.push(target);
        byName.set(sym.name, list);
        freeFunctionsByCrate.set(crate, byName);
      }
    }
  }
  const isFunction = (target: RustResolvedTarget) =>
    (itemIndex.get(target.filePath)?.get(target.name)?.functions ?? 0) === 1;
  const uniqueFunction = (targets: RustResolvedTarget[] | undefined) =>
    targets?.length === 1 && isFunction(targets[0]!) ? targets[0]! : null;

  // Types the workspace declares (struct, enum, trait, type alias).
  const declaredTypeNames = new Set<string>();
  const symbolsByFile = new Map<string, RustResolverFileInput["symbols"]>();
  for (const file of rustFiles) {
    symbolsByFile.set(file.filePath, file.symbols);
    for (const sym of file.symbols) {
      if (
        /^(?:class|struct|enum|trait|type|interface)$/.test(sym.symbolType) &&
        !sym.name.includes("::")
      ) {
        declaredTypeNames.add(sym.name);
      }
    }
  }

  const callerBodies = new Map<string, string | null>();
  const linesCache = new Map<string, string[] | null>();
  const readLines = (rel: string): string[] | null => {
    let lines = linesCache.get(rel);
    if (lines === undefined) {
      lines = readContent(rel)?.split("\n") ?? null;
      linesCache.set(rel, lines);
    }
    return lines;
  };

  /** The target's crate is the caller's own crate or one it depends on. */
  function crateReachable(callerFile: string, targetFile: string): boolean {
    const from = crateForFile.get(callerFile);
    const to = crateForFile.get(targetFile);
    if (!from || !to || from === to) return true;
    if (!from.dependencies) return false;
    return (
      (!!to.cargoPackage && from.dependencies.has(to.cargoPackage)) ||
      (!!to.packageName && from.dependencies.has(to.packageName))
    );
  }

  /**
   * The declared type of `receiver` inside the caller, from a parameter
   * (`cx: &mut TestAppContext`) or a `let` (`let x: T` / `let x = T::new(…)` /
   * `let x = T { … }`). Returns the type's last path segment, or null when
   * the source does not say.
   */
  function receiverTypeHint(filePath: string, callerName: string, receiver: string): string | null {
    const bodyKey = `${filePath}\u0000${callerName}`;
    let body = callerBodies.get(bodyKey);
    if (body === undefined) {
      const sym = symbolsByFile.get(filePath)?.find((s) => s.name === callerName);
      const lines = sym?.startLine && sym.endLine ? readLines(filePath) : null;
      body = lines ? lines.slice(sym!.startLine! - 1, sym!.endLine).join("\n") : null;
      callerBodies.set(bodyKey, body);
    }
    if (body === null) return null;
    const name = receiver.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    // A type path with optional generics: `&mut Entity<Workspace>`.
    const typeText = String.raw`(?:&\s*(?:'\w+\s+)?(?:mut\s+)?)?((?:\w+::)*[A-Z]\w*(?:<[^;{}()=]*>)?)`;
    const patterns = [
      // A parameter or annotated binding: `name: Type` then `,` `)` `=` `;` `|`.
      // (A struct field initializer `name: Type { … }` or `name: Type::new()`
      // does not match.)
      new RegExp(String.raw`\b${name}\s*:\s*${typeText}\s*[,)=;|]`),
      new RegExp(String.raw`\blet\s+(?:mut\s+)?${name}\s*=\s*${typeText}\s*(?:::|\{)`),
      // A unit struct value: `let x = Type;` (`None` is no type).
      new RegExp(String.raw`\blet\s+(?:mut\s+)?${name}\s*=\s*((?:\w+::)*(?!None\b)[A-Z]\w*)\s*;`),
    ];
    for (const re of patterns) {
      const m = re.exec(body);
      if (m) return m[1]!;
    }
    return null;
  }

  /**
   * `x.m()` with a receiver of unknown type: the one workspace method named
   * `m`, when its crate is reachable from the caller and the receiver's
   * declared type (when the source shows one) is the method's type.
   */
  /**
   * Methods the workspace calls on a dependency's type: `name.m(` where the
   * same file declares `name: Type` and `Type` is not a workspace type
   * (`executor: BackgroundExecutor` … `executor.run_until_parked()`). A
   * workspace method sharing such a name is not placed by name alone.
   * Built once, on the first name-only lookup.
   */
  let externalMethodNames: Set<string> | null = null;
  function methodsSeenOnDependencyTypes(): Set<string> {
    if (externalMethodNames) return externalMethodNames;
    externalMethodNames = new Set();
    const typed = /\b([a-z_]\w*)\s*:\s*&?\s*(?:'\w+\s+)?(?:mut\s+)?((?:\w+::)*[A-Z]\w*)\s*[,)=;|]/g;
    const call = /\b([a-z_]\w*)\s*\.\s*([a-z_]\w*)\s*(?:::<[^()]*>)?\(/g;
    for (const file of rustFiles) {
      const lines = readLines(file.filePath);
      if (!lines) continue;
      // Scope each binding to the function that declares it.
      for (const sym of file.symbols) {
        if (sym.symbolType !== "function" || !sym.startLine || !sym.endLine) continue;
        const body = lines.slice(sym.startLine - 1, sym.endLine).join("\n");
        const external = new Map<string, boolean>();
        for (const m of body.matchAll(typed)) {
          // `Type`, `crate_x::Type` or `Enum::Variant`: external only when no
          // segment is a workspace type, and only if every binding of the
          // name in this function is external.
          const isExternal = !m[2]!.split("::").some((seg) => declaredTypeNames.has(seg));
          external.set(m[1]!, (external.get(m[1]!) ?? true) && isExternal);
        }
        if (![...external.values()].some(Boolean)) continue;
        for (const m of body.matchAll(call)) {
          if (external.get(m[1]!) && isDistinctiveMethodName(m[2]!)) {
            externalMethodNames.add(m[2]!);
          }
        }
      }
    }
    return externalMethodNames;
  }

  function resolveByMethodName(
    filePath: string,
    callerName: string,
    receiver: string,
    method: string,
  ): RustResolvedTarget | null {
    const namedReceiver = /^\w+$/.test(receiver) && receiver !== "_" && receiver !== "self";
    const hint = namedReceiver ? receiverTypeHint(filePath, callerName, receiver) : null;
    // `Entity<Workspace>` → ["Entity", "Workspace"]: the type and its
    // generic arguments, since wrappers forward to what they hold.
    const hintTypes = hint ? (hint.match(/[A-Z]\w*/g) ?? []).filter((t) => t !== "Self") : [];
    for (const typeName of hintTypes) {
      // The source names the receiver's type: `Type::m`, whatever the name.
      const typed = uniqueFunction(labelTargets.get(`${typeName}::${method}`));
      if (typed && crateReachable(filePath, typed.filePath)) return typed;
    }
    // The source names a type that has no `m` of its own: the method comes
    // from a dependency, a trait or `Deref`, which the name cannot place.
    if (hintTypes.length > 0) return null;
    if (!isDistinctiveMethodName(method) || methodsSeenOnDependencyTypes().has(method)) return null;
    const hit = uniqueFunction(methodsByName.get(method));
    if (!hit || !crateReachable(filePath, hit.filePath)) return null;
    // `impl LocalTrait for Entity<T>`: a method on a dependency's type, whose
    // own inherent methods (`read_with`) the name would shadow. Only a long,
    // specific name (three words or more) is trusted there.
    const owner = hit.name.slice(0, hit.name.lastIndexOf("::")).replace(/<.*$/, "");
    if (!declaredTypeNames.has(owner.split("::").pop()!) && method.split("_").length < 3) {
      return null;
    }
    // A call result (`div().on_action(…)`) is often a dependency's builder
    // type: only trust the name inside the method's own crate.
    if (receiver === "_" && crateForFile.get(filePath) !== crateForFile.get(hit.filePath)) {
      return null;
    }
    return hit;
  }

  const queue: RustModule[] = crates.flatMap((c) => c.roots);
  const visitedPairs = new Set<string>();
  while (queue.length > 0) {
    const mod = queue.shift()!;
    const visitKey = `${mod.crate.dir}:${mod.file}`;
    if (visitedPairs.has(visitKey)) continue;
    visitedPairs.add(visitKey);
    const content = readContent(mod.file);
    if (content === null) continue;
    // A crate root (`lib.rs`, `[lib] path`, a bin) owns its own directory.
    const ownedDir = mod.parent === null ? dirnameRel(mod.file) : moduleOwnedDir(mod.file);
    for (const name of topLevelModDecls(content)) {
      const a = ownedDir === "" ? `${name}.rs` : `${ownedDir}/${name}.rs`;
      const b = ownedDir === "" ? `${name}/mod.rs` : `${ownedDir}/${name}/mod.rs`;
      const hasA = fileSet.has(a);
      const hasB = fileSet.has(b);
      if (hasA === hasB) continue; // both or neither: unresolved
      const childFile = hasA ? a : b;
      // A file may only be a module under one crate; a second claim marks it
      // ambiguous (moduleForFile returns null).
      const child = attachModule(mod.crate, childFile, mod);
      mod.children.set(name, child);
      queue.push(child);
    }
  }

  function bindingsForFile(file: string): Map<string, Set<string>> {
    return fileBindings.get(file) ?? new Map();
  }

  /**
   * Resolve a `::`-joined path to a module or item position.
   * `scopeFile` is the file the path is evaluated in — the calling file for
   * direct paths, or the declaring file when a `use` binding forwards.
   * `hops` counts use-binding forwards (cycle guard).
   */
  function resolvePath(segments: string[], scopeFile: string, hops: number): PathPosition | null {
    if (segments.length === 0 || hops > MAX_FORWARD_HOPS) return null;
    const callerModule = moduleForFile(scopeFile);
    const crate = crateForFile.get(scopeFile);
    const seg0 = segments[0];
    let i = 0;
    let pos: PathPosition | null = null;

    if (seg0 === "crate") {
      // The crate root of the scope file's own root module.
      const roots = (modulesByFile.get(scopeFile) ?? [])
        .map((m) => {
          let m2: RustModule = m;
          while (m2.parent) m2 = m2.parent;
          return m2;
        })
        .filter((m, idx, arr) => arr.indexOf(m) === idx);
      if (roots.length === 1) pos = { kind: "module", module: roots[0] };
      i = 1;
    } else if (seg0 === "self") {
      if (callerModule) pos = { kind: "module", module: callerModule };
      i = 1;
    } else if (seg0 === "super") {
      let mod = callerModule;
      while (i < segments.length && segments[i] === "super") {
        mod = mod?.parent ?? null;
        i++;
      }
      if (mod) pos = { kind: "module", module: mod };
    } else {
      const bound = bindingsForFile(scopeFile).get(seg0);
      if (bound && bound.size > 1) return null; // conflicting bindings
      if (bound && bound.size === 1) {
        const target = resolvePath([...bound][0].split("::"), scopeFile, hops + 1);
        if (!target) return null;
        pos = target;
        i = 1;
      }
      if (!pos && callerModule) {
        const child = callerModule.children.get(seg0);
        if (child) {
          pos = { kind: "module", module: child };
          i = 1;
        }
      }
      if (!pos && crate?.libRoot && seg0 === crate.packageName && crate.packageName) {
        pos = { kind: "module", module: crate.libRoot };
        i = 1;
      }
      if (!pos) {
        // Another workspace crate by its library name.
        const other = cratesByName.get(seg0);
        if (other?.libRoot) {
          pos = { kind: "module", module: other.libRoot };
          i = 1;
        }
      }
      if (!pos) {
        // Item of the scope file — enables `Type::function` on an unbound
        // local type.
        const items = itemIndex.get(scopeFile)?.get(seg0);
        if (items && items.total >= 1) {
          pos = { kind: "item", file: scopeFile, name: seg0 };
          i = 1;
        } else {
          return null;
        }
      }
    }
    if (!pos) return null;

    // Walk the remaining segments.
    for (; i < segments.length; i++) {
      const seg = segments[i];
      const last = i === segments.length - 1;
      if (pos!.kind === "item") {
        // An item accepts at most a `Type::member` continuation.
        if (!last) return null;
        return { kind: "item", file: pos!.file, name: `${pos!.name}::${seg}` };
      }
      const mod: RustModule = (pos as { kind: "module"; module: RustModule }).module;
      const child = mod.children.get(seg);
      if (child) {
        pos = { kind: "module", module: child };
        continue;
      }
      const items = itemIndex.get(mod.file)?.get(seg);
      if (items && items.total >= 1) {
        pos = { kind: "item", file: mod.file, name: seg };
        continue;
      }
      if (!last) return null;
      // Forwarding: the module lacks the item but binds the name via `use`.
      const bound = mod.bindings.get(seg);
      if (bound && bound.size === 1) {
        return resolvePath([...bound][0].split("::"), mod.file, hops + 1);
      }
      return null;
    }
    return pos;
  }

  /** File that defines item `name`, via caller-file item or a use binding. */
  function typeDefiningFile(name: string, fromFile: string): string | null {
    const items = itemIndex.get(fromFile)?.get(name);
    if (items && items.total >= 1) return fromFile;
    const bound = bindingsForFile(fromFile).get(name);
    if (bound && bound.size === 1) {
      const pos = resolvePath([...bound][0].split("::"), fromFile, 0);
      if (pos?.kind === "item") return pos.file;
    }
    return null;
  }

  /** Count of `T::m` function symbols in a file. */
  function methodCount(file: string, label: string): number {
    return itemIndex.get(file)?.get(label)?.functions ?? 0;
  }

  /** `Self::f` / `self.f` / `Type::f` resolution. */
  function resolveTypeMethod(
    fromFile: string,
    typeName: string | null,
    method: string,
  ): RustResolvedTarget | null {
    if (!typeName) return null;
    const label = `${typeName}::${method}`;
    const inFile = methodCount(fromFile, label);
    if (inFile === 1) return { filePath: fromFile, name: label };
    if (inFile > 1) return null;
    const defFile = typeDefiningFile(typeName, fromFile);
    if (!defFile || defFile === fromFile) return null;
    return methodCount(defFile, label) === 1 ? { filePath: defFile, name: label } : null;
  }

  const structFieldsCache = new Map<string, StructFields | null>();
  /** Fields of the one `struct typeName` that `fromFile` sees. */
  function structFieldsFor(fromFile: string, typeName: string): StructFields | null {
    const defFile = typeDefiningFile(typeName, fromFile);
    if (!defFile) return null;
    const key = `${defFile}\u0000${typeName}`;
    const cached = structFieldsCache.get(key);
    if (cached !== undefined) return cached;
    let fields: StructFields | null = null;
    const structs = (symbolsByFile.get(defFile) ?? []).filter(
      (s) => s.name === typeName && s.symbolType === "struct",
    );
    const sym = structs.length === 1 ? structs[0]! : null;
    const lines = sym?.startLine && sym.endLine ? readLines(defFile) : null;
    if (sym && lines) {
      const text = blankRustCode(lines.slice(sym.startLine! - 1, sym.endLine).join("\n"));
      const parsed = parseStructFields(text, typeName);
      if (parsed) fields = { file: defFile, ...parsed };
    }
    structFieldsCache.set(key, fields);
    return fields;
  }

  /**
   * `self.field.m()`: the struct of the caller's `Self` declares `field: T`
   * (or `Box`/`Rc`/`Arc<T>`, a reference to `T`) and `T` is a workspace type
   * whose `T::m` is unique. `undefined` when the field's type is not known
   * to be a workspace type (the caller then falls back to the name rules).
   */
  function resolveSelfFieldCall(
    filePath: string,
    callerName: string,
    field: string,
    method: string,
  ): RustResolvedTarget | null | undefined {
    if (!callerName.includes("::")) return undefined;
    const selfType = callerName.slice(0, callerName.lastIndexOf("::")).replace(/<.*$/, "");
    if (!/^[A-Za-z_]\w*$/.test(selfType)) return undefined;
    const fields = structFieldsFor(filePath, selfType);
    const declared = fields?.types.get(field);
    if (!fields || !declared) return undefined;
    const fieldType = plainFieldType(declared, fields.generics);
    if (!fieldType) return undefined;
    if (fieldType.wrapped && RUST_WRAPPER_METHODS.has(method)) return null;
    const segs = fieldType.path.split("::");
    const name = segs[segs.length - 1]!;
    let typeFile: string | null = null;
    if (segs.length === 1) {
      typeFile = typeDefiningFile(name, fields.file);
    } else {
      const pos = resolvePath(segs, fields.file, 0);
      typeFile = pos?.kind === "item" && pos.name === name ? pos.file : null;
    }
    // A type alias or trait names no inherent methods of its own.
    if (
      typeFile &&
      !(symbolsByFile.get(typeFile) ?? []).some(
        (s) => s.name === name && /^(?:struct|enum|union)$/.test(s.symbolType),
      )
    ) {
      return undefined;
    }
    const label = `${name}::${method}`;
    if (!typeFile) {
      // No module tree (no Cargo.toml): an in-crate `use` path still proves
      // a workspace type; its one `T::m` answers.
      const bound = segs.length === 1 ? bindingsForFile(fields.file).get(name) : null;
      const inCrate =
        (bound?.size === 1 && /^(?:crate|self|super)::/.test([...bound][0]!)) ||
        /^(?:crate|self|super)::/.test(fieldType.path);
      if (!inCrate || crateForFile.has(filePath) || !declaredTypeNames.has(name)) return undefined;
      return uniqueFunction(labelTargets.get(label));
    }
    const inFile = methodCount(typeFile, label);
    if (inFile === 1) return { filePath: typeFile, name: label };
    if (inFile > 1) return null;
    // The impl lives in another file of the type's crate.
    const hit = uniqueFunction(labelTargets.get(label));
    if (!hit || crateForFile.get(hit.filePath) !== crateForFile.get(typeFile)) return null;
    return crateReachable(filePath, hit.filePath) ? hit : null;
  }

  function resolveCall(
    filePath: string,
    callerName: string,
    calleeName: string,
    shadowedLocal?: boolean,
  ): RustResolvedTarget | null {
    let target: RustResolvedTarget | null = null;

    if (calleeName.includes(".")) {
      // `self.method()` resolves through the caller's type. Any other
      // receiver (a local, a field, a call result `_`) is a value of unknown
      // type: only a method name defined once in the workspace answers, so a
      // local receiver (`shadowedLocal`) does not stop it.
      const segs = calleeName.split(".");
      const method = segs[segs.length - 1];
      if (!shadowedLocal && segs.length === 2 && segs[0] === "self" && method) {
        const typeName = callerName.includes("::")
          ? callerName.slice(0, callerName.lastIndexOf("::"))
          : null;
        target = resolveTypeMethod(filePath, typeName, method);
      }
      // `self.field.m()`: the field's declared type decides; never a guess.
      if (segs.length === 3 && segs[0] === "self" && method) {
        const field = resolveSelfFieldCall(filePath, callerName, segs[1]!, method);
        if (field !== undefined) return field;
      }
      if (!target && method && segs[0] !== "Self") {
        target = resolveByMethodName(filePath, callerName, segs.slice(0, -1).join("."), method);
      }
      return target;
    }
    if (shadowedLocal) return null;
    if (calleeName.includes("::")) {
      const segs = calleeName.split("::");
      const last = segs[segs.length - 1];
      if (segs[0] === "Self") {
        const typeName = callerName.includes("::")
          ? callerName.slice(0, callerName.lastIndexOf("::"))
          : null;
        target = segs.length === 2 && last ? resolveTypeMethod(filePath, typeName, last) : null;
      } else {
        const pos = resolvePath(segs, filePath, 0);
        if (pos?.kind === "item") {
          const items = itemIndex.get(pos.file)?.get(pos.name);
          if (items && items.functions === 1) {
            target = { filePath: pos.file, name: pos.name };
          }
        } else if (!pos && segs.length === 2 && /^[A-Z]/.test(segs[0]!)) {
          // `Type::f()` where `Type` comes from a glob import or another
          // crate's re-export: the one `Type::f` in the workspace.
          target = uniqueFunction(labelTargets.get(calleeName));
        }
        // A path ending at a module is not callable.
      }
    } else if (/^\w+$/.test(calleeName)) {
      const items = itemIndex.get(filePath)?.get(calleeName);
      if (items && items.functions === 1) {
        target = { filePath, name: calleeName };
      } else if (!items || items.functions === 0) {
        const bound = bindingsForFile(filePath).get(calleeName);
        if (bound && bound.size === 1) {
          const pos = resolvePath([...bound][0].split("::"), filePath, 0);
          if (pos?.kind === "item") {
            const targetItems = itemIndex.get(pos.file)?.get(pos.name);
            if (targetItems && targetItems.functions === 1) {
              target = { filePath: pos.file, name: pos.name };
            }
          }
        }
      }
      // items.functions > 1 → ambiguous → drop.
      if (!target && !items && globImportFiles.has(filePath)) {
        // A name brought in by `use something::*`: the one free function of
        // that name in the same crate.
        const crate = crateForFile.get(filePath);
        const candidates = crate ? freeFunctionsByCrate.get(crate)?.get(calleeName) : undefined;
        if (
          calleeName.length >= 4 &&
          candidates?.length === 1 &&
          candidates[0]!.filePath !== filePath
        ) {
          target = isFunction(candidates[0]!) ? candidates[0]! : null;
        }
      }
    }

    // Self-edges are kept only for syntactic self calls (see index-workspace.ts).
    return target;
  }

  return { resolveCall };
}

// The `shadowedLocal` marker lives in languages.ts (markRustCallShadowing) —
// it runs inside the regex/WASM parsers and on native batch results.
