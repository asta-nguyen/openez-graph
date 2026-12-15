// Ground truth for TypeScript callers: asks the TypeScript language service (the
// engine behind tsserver) for every reference to each symbol and keeps the ones
// that are calls. Usage:
//   bun benchmarks/scripts/ts-callers.ts <repoRoot> <symbols.json> <out.json>
// Workspace packages (@scope/name) are mapped to their source through `paths`,
// so the repo needs no `npm install`.
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import ts from "typescript";

const [repoRoot, symbolsFile, outFile] = process.argv.slice(2);
if (!repoRoot || !symbolsFile || !outFile) {
  console.error("usage: ts-callers.ts <repoRoot> <symbols.json> <out.json>");
  process.exit(1);
}
const root = path.resolve(repoRoot);
const symbols: Array<{ file: string; name: string }> = JSON.parse(
  fs.readFileSync(symbolsFile, "utf8"),
);

const files = execFileSync("git", ["ls-files", "*.ts", "*.tsx"], { cwd: root, encoding: "utf8" })
  .split("\n")
  .filter((file) => file && !file.endsWith(".d.ts") && !file.includes("node_modules"))
  .map((file) => path.join(root, file));

// @scope/name -> package source entry, from each workspace package.json.
const paths: Record<string, string[]> = {};
for (const manifest of execFileSync("git", ["ls-files", "*package.json"], {
  cwd: root,
  encoding: "utf8",
})
  .split("\n")
  .filter(Boolean)) {
  const pkg = JSON.parse(fs.readFileSync(path.join(root, manifest), "utf8"));
  if (!pkg.name || manifest.includes("node_modules")) continue;
  const dir = path.dirname(manifest);
  const dot = pkg.exports?.["."];
  const entry =
    (typeof dot === "object" && (dot["excalidraw-source"] ?? dot.source)) ||
    pkg.source ||
    (fs.existsSync(path.join(root, dir, "src/index.ts")) ? "./src/index.ts" : null);
  if (!entry) continue;
  paths[pkg.name] = [path.join(dir, entry)];
  const srcDir = fs.existsSync(path.join(root, dir, "src")) ? path.join(dir, "src") : dir;
  paths[`${pkg.name}/*`] = [`${srcDir}/*`, `${dir}/*`];
}

const options: ts.CompilerOptions = {
  target: ts.ScriptTarget.ESNext,
  module: ts.ModuleKind.ESNext,
  moduleResolution: ts.ModuleResolutionKind.Bundler,
  jsx: ts.JsxEmit.ReactJSX,
  allowJs: true,
  skipLibCheck: true,
  noEmit: true,
  baseUrl: root,
  paths,
  resolveJsonModule: true,
};
const snapshots = new Map<string, ts.IScriptSnapshot>();
const host: ts.LanguageServiceHost = {
  getScriptFileNames: () => files,
  getScriptVersion: () => "1",
  getScriptSnapshot: (fileName) => {
    if (!fs.existsSync(fileName)) return undefined;
    let snapshot = snapshots.get(fileName);
    if (!snapshot) {
      snapshot = ts.ScriptSnapshot.fromString(fs.readFileSync(fileName, "utf8"));
      snapshots.set(fileName, snapshot);
    }
    return snapshot;
  },
  getCurrentDirectory: () => root,
  getCompilationSettings: () => options,
  getDefaultLibFileName: (o) => ts.getDefaultLibFilePath(o),
  fileExists: ts.sys.fileExists,
  readFile: ts.sys.readFile,
  readDirectory: ts.sys.readDirectory,
  directoryExists: ts.sys.directoryExists,
  getDirectories: ts.sys.getDirectories,
};
const service = ts.createLanguageService(host, ts.createDocumentRegistry());
const program = service.getProgram()!;

function findDeclaration(sourceFile: ts.SourceFile, qualified: string): ts.Node | undefined {
  const [first, second] = qualified.split(".");
  let found: ts.Node | undefined;
  const visit = (node: ts.Node) => {
    if (found) return;
    if (second) {
      if (ts.isClassDeclaration(node) && node.name?.text === first) {
        for (const member of node.members) {
          if (member.name && ts.isIdentifier(member.name) && member.name.text === second) {
            found = member.name;
          }
        }
      }
    } else if (
      (ts.isFunctionDeclaration(node) || ts.isVariableDeclaration(node)) &&
      node.name &&
      ts.isIdentifier(node.name) &&
      node.name.text === first
    ) {
      found = node.name;
    }
    if (!found) ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return found;
}

function tokenAt(sourceFile: ts.SourceFile, position: number): ts.Node | undefined {
  let match: ts.Node | undefined;
  const visit = (node: ts.Node) => {
    if (position >= node.getStart(sourceFile) && position < node.getEnd()) {
      match = node;
      ts.forEachChild(node, visit);
    }
  };
  visit(sourceFile);
  return match;
}

const isFunctionLike = (node: ts.Node) =>
  ts.isFunctionDeclaration(node) ||
  ts.isMethodDeclaration(node) ||
  ts.isFunctionExpression(node) ||
  ts.isArrowFunction(node) ||
  ts.isConstructorDeclaration(node) ||
  ts.isGetAccessorDeclaration(node) ||
  ts.isSetAccessorDeclaration(node);

const results: Record<string, unknown> = {};
for (const symbol of symbols) {
  const fileName = path.join(root, symbol.file);
  const sourceFile = program.getSourceFile(fileName);
  const declaration = sourceFile && findDeclaration(sourceFile, symbol.name);
  if (!sourceFile || !declaration) {
    console.error(`not found: ${symbol.file} ${symbol.name}`);
    continue;
  }
  const references =
    service
      .findReferences(fileName, declaration.getStart(sourceFile))
      ?.flatMap((entry) => entry.references) ?? [];
  const calls: Array<{ path: string; line: number; topLevel: boolean }> = [];
  let otherReferences = 0;
  for (const reference of references) {
    if (reference.isDefinition) continue;
    const refFile = program.getSourceFile(reference.fileName);
    if (!refFile) continue;
    const node = tokenAt(refFile, reference.textSpan.start);
    if (!node || !ts.isIdentifier(node)) continue;
    let callee: ts.Node = node;
    if (ts.isPropertyAccessExpression(node.parent) && node.parent.name === node)
      callee = node.parent;
    const parent = callee.parent;
    const isCall =
      (ts.isCallExpression(parent) && parent.expression === callee) ||
      (ts.isNewExpression(parent) && parent.expression === callee);
    if (!isCall) {
      otherReferences++;
      continue;
    }
    let scope: ts.Node | undefined = parent;
    while (scope && !isFunctionLike(scope)) scope = scope.parent;
    // A function stored in a class field or a variable belongs to that function, not the module.
    calls.push({
      path: path.relative(root, reference.fileName).split(path.sep).join("/"),
      line: refFile.getLineAndCharacterOfPosition(node.getStart(refFile)).line + 1,
      topLevel: !scope,
    });
  }
  calls.sort((a, b) => a.path.localeCompare(b.path) || a.line - b.line);
  results[`${symbol.file}#${symbol.name}`] = {
    calls,
    otherReferences,
  };
  console.error(`${symbol.name}: ${calls.length} calls, ${otherReferences} other references`);
}
fs.writeFileSync(outFile, JSON.stringify(results, null, 2) + "\n");
