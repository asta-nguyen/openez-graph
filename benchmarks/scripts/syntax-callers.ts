// Ground truth for Rust and Go callers, from the tree-sitter syntax tree.
// Usage:
//   bun benchmarks/scripts/syntax-callers.ts <rust|go> <repoRoot> <symbols.json> <truth.json> [count] [subdir...]
// Without a compiler front end there is no type information, so the script
// only uses functions whose name is defined exactly once in the scanned
// files (no other function, method or trait method shares it) and is long
// enough not to clash with a method of an outside crate or package. For such
// a name, every call whose last path segment is that name (`name()`,
// `x.name()`, `Type::name()`, `pkg.Name()`, and in Rust `name(` inside a
// macro's arguments) is a call of that function.
// When symbols.json exists it is reused; otherwise `count` symbols with 5 to
// 200 call sites are picked by the SHA-1 of their name, so the pick is fixed
// for a given commit. `subdir` limits the scan (default: the whole repo).
// Writes {"file#name": {"calls": [{"path", "line", "topLevel"}]}} like
// py-callers.py, with Rust methods as `Type::name` (OpenEZ's label).
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { parseContent } from "../../packages/indexer/src/tree-sitter/loader";

type Language = "rust" | "go";
const [language, repoRoot, symbolsFile, truthFile, countArg = "15", ...subdirs] =
  process.argv.slice(2) as [Language, string, string, string, string?, ...string[]];
const root = path.resolve(repoRoot);
const extension = language === "rust" ? ".rs" : ".go";
const SKIP_DIRS = new Set([".git", "target", "node_modules", "vendor", "testdata", ".openez"]);

function* walk(dir: string): Generator<string> {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith(".") && entry.name !== ".") continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) yield* walk(full);
    } else if (entry.name.endsWith(extension)) yield full;
  }
}

type Definition = { file: string; name: string; label: string; line: number };
type Call = { path: string; line: number; topLevel: boolean };
const definitions = new Map<string, Definition[]>();
const calls = new Map<string, Call[]>();

const addCall = (name: string, call: Call) => {
  const list = calls.get(name) ?? [];
  if (!list.some((c) => c.path === call.path && c.line === call.line)) list.push(call);
  calls.set(name, list);
};

const FUNCTION_TYPES =
  language === "rust"
    ? new Set(["function_item", "function_signature_item"])
    : new Set(["function_declaration", "method_declaration"]);
const ENCLOSING_FUNCTION =
  language === "rust"
    ? new Set(["function_item", "closure_expression"])
    : new Set(["function_declaration", "method_declaration", "func_literal"]);

function lastSegment(node: any): string | null {
  if (!node) return null;
  switch (node.type) {
    case "identifier":
    case "field_identifier":
      return node.text;
    case "scoped_identifier":
      return node.childForFieldName("name")?.text ?? null;
    case "field_expression":
      return node.childForFieldName("field")?.text ?? null;
    case "selector_expression":
      return node.childForFieldName("field")?.text ?? null;
    case "generic_function":
      return lastSegment(node.childForFieldName("function"));
    default:
      return null;
  }
}

function implType(node: any): string | null {
  for (let current = node.parent; current; current = current.parent) {
    if (current.type === "impl_item") {
      const type = current.childForFieldName("type");
      if (!type) return null;
      const base = type.type === "generic_type" ? type.childForFieldName("type") : type;
      return base?.text.replace(/^.*::/, "") ?? null;
    }
    if (current.type === "trait_item") return current.childForFieldName("name")?.text ?? null;
    if (current.type === "function_item") return null;
  }
  return null;
}

function goReceiverType(node: any): string | null {
  const receiver = node.childForFieldName("receiver");
  const match = receiver?.text.match(/\*?\s*([A-Za-z_]\w*)\s*(?:\[[^\]]*\])?\s*\)$/);
  return match?.[1] ?? null;
}

const isTopLevel = (node: any) => {
  for (let current = node.parent; current; current = current.parent) {
    if (ENCLOSING_FUNCTION.has(current.type)) return false;
  }
  return true;
};

const MACRO_CALL = /(?:^|[^\w$])([A-Za-z_]\w*)\s*(?:::<[^>]*>)?\s*\(/g;

const files = (subdirs.length ? subdirs.map((d) => path.join(root, d)) : [root]).flatMap((d) => [
  ...walk(d),
]);
for (const file of files) {
  const relative = path.relative(root, file).split(path.sep).join("/");
  const source = fs.readFileSync(file, "utf8");
  const tree = await parseContent(language, source);
  if (!tree) continue;
  const stack: any[] = [tree.rootNode];
  while (stack.length) {
    const node = stack.pop();
    if (FUNCTION_TYPES.has(node.type)) {
      const name = node.childForFieldName("name")?.text;
      if (name) {
        const owner = language === "rust" ? implType(node) : goReceiverType(node);
        const label = owner ? `${owner}::${name}` : name;
        const list = definitions.get(name) ?? [];
        list.push({ file: relative, name, label, line: node.startPosition.row + 1 });
        definitions.set(name, list);
      }
    } else if (node.type === "call_expression") {
      const name = lastSegment(node.childForFieldName("function"));
      if (name) {
        addCall(name, {
          path: relative,
          line: node.startPosition.row + 1,
          topLevel: isTopLevel(node),
        });
      }
    } else if (language === "rust" && node.type === "token_tree") {
      // Macro arguments stay unparsed token trees: scan their text.
      if (node.parent?.type === "macro_invocation" || node.parent?.type === "token_tree") {
        if (node.parent.type === "macro_invocation") {
          const text: string = node.text;
          const lineStarts = [0];
          for (let i = 0; i < text.length; i++) if (text[i] === "\n") lineStarts.push(i + 1);
          for (const match of text.matchAll(MACRO_CALL)) {
            const offset = match.index! + match[0].indexOf(match[1]!);
            let line = 0;
            while (line + 1 < lineStarts.length && lineStarts[line + 1]! <= offset) line++;
            addCall(match[1]!, {
              path: relative,
              line: node.startPosition.row + 1 + line,
              topLevel: isTopLevel(node),
            });
          }
        }
        continue;
      }
    }
    for (let i = node.namedChildCount - 1; i >= 0; i--) stack.push(node.namedChild(i));
  }
  tree.delete();
}

const minLength = language === "rust" ? 10 : 12;
const eligible = (name: string) =>
  (definitions.get(name)?.length ?? 0) === 1 &&
  name.length >= minLength &&
  (language === "go" || name.includes("_")) &&
  !name.startsWith("test_") &&
  !/^(Test|Benchmark|Fuzz|Example)/.test(name);

let symbols: Array<{ file: string; name: string; line: number }>;
if (fs.existsSync(symbolsFile)) {
  symbols = JSON.parse(fs.readFileSync(symbolsFile, "utf8"));
} else {
  const sha = (name: string) => crypto.createHash("sha1").update(name).digest("hex");
  symbols = [...definitions.keys()]
    .filter((name) => eligible(name))
    .filter((name) => {
      const count = calls.get(name)?.length ?? 0;
      return count >= 5 && count <= 200;
    })
    .sort((a, b) => (sha(a) < sha(b) ? -1 : 1))
    .slice(0, Number(countArg))
    .map((name) => {
      const definition = definitions.get(name)![0]!;
      return { file: definition.file, name: definition.label, line: definition.line };
    });
  fs.writeFileSync(symbolsFile, `${JSON.stringify(symbols, null, 1)}\n`);
}

const truth: Record<string, { calls: Call[] }> = {};
for (const symbol of symbols) {
  const short = symbol.name.split("::").at(-1)!;
  if (!eligible(short)) console.error(`warning: ${symbol.name} is no longer unique`);
  const list = (calls.get(short) ?? []).sort((a, b) =>
    a.path === b.path ? a.line - b.line : a.path < b.path ? -1 : 1,
  );
  truth[`${symbol.file}#${symbol.name}`] = { calls: list };
  console.error(`${symbol.name}: ${list.length} calls`);
}
fs.writeFileSync(truthFile, `${JSON.stringify(truth, null, 1)}\n`);
