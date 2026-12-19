// Builds a standalone `openez` executable with `bun build --compile`: the Bun runtime, the CLI,
// the OpenEZ native addon, oxc-parser's addon and the SQLite templates in one file, so the
// machine needs neither Bun nor Node.
//   bun apps/cli/scripts/build-binary.ts [--target <target>] [--outfile <path>] [--aot]
// Targets: linux-x64, linux-arm64, darwin-x64, darwin-arm64, win32-x64 (default: this machine).
// Build on the target platform: the native addon (`pnpm --filter @openez-graph/native build`)
// and oxc-parser's addon package must be the ones for that platform. macOS builds are not
// signed for distribution; see apps/cli/scripts/sign-macos.sh.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

const TARGETS = {
  "linux-x64": { bun: "bun-linux-x64", napi: "linux-x64-gnu" },
  "linux-arm64": { bun: "bun-linux-arm64", napi: "linux-arm64-gnu" },
  "darwin-x64": { bun: "bun-darwin-x64", napi: "darwin-x64" },
  "darwin-arm64": { bun: "bun-darwin-arm64", napi: "darwin-arm64" },
  "win32-x64": { bun: "bun-windows-x64", napi: "win32-x64-msvc" },
} as const;
type Target = keyof typeof TARGETS;

const repoRoot = path.resolve(import.meta.dir, "../../..");
const cliDir = path.join(repoRoot, "apps/cli");

function option(name: string): string | undefined {
  const index = process.argv.indexOf(name);
  return index === -1 ? undefined : process.argv[index + 1];
}

const target = (option("--target") ?? `${process.platform}-${process.arch}`) as Target;
if (!(target in TARGETS)) {
  console.error(`Unsupported target '${target}'. Supported: ${Object.keys(TARGETS).join(", ")}.`);
  process.exit(2);
}
const { bun: bunTarget, napi } = TARGETS[target];
const exe = target.startsWith("win32") ? ".exe" : "";
const outfile = path.resolve(
  option("--outfile") ?? path.join(cliDir, "bin", `openez-${target}${exe}`),
);

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

// Release notes for the dashboard's Changelog page.
const changelog = path.join(repoRoot, "CHANGELOG.md");
if (!fs.existsSync(changelog)) fail(`Missing ${changelog}.`);

// OpenEZ native addon (tree-sitter parsers and the fast scanner).
const nativeAddon = path.join(repoRoot, "packages/native", `index.${napi}.node`);
if (!fs.existsSync(nativeAddon)) {
  fail(`Missing ${path.relative(repoRoot, nativeAddon)}. Build it on a ${target} machine first.`);
}

// oxc-parser's addon for the target, from its optional dependency package.
const cliRequire = createRequire(path.join(cliDir, "package.json"));
const oxcRequire = createRequire(cliRequire.resolve("oxc-parser"));
let oxcAddon: string;
try {
  oxcAddon = oxcRequire.resolve(`@oxc-parser/binding-${napi}/parser.${napi}.node`);
} catch {
  fail(`Missing @oxc-parser/binding-${napi}. Install it with pnpm (supportedArchitectures).`);
}

// SQLite templates with the current schema.
execFileSync(process.execPath, [path.join(repoRoot, "packages/db/scripts/build-template.ts")], {
  cwd: repoRoot,
  stdio: "inherit",
});
const templates = ["template.sqlite", "registry-template.sqlite"].map((name) => {
  const file = path.join(repoRoot, "packages/db", name);
  if (!fs.existsSync(file)) fail(`Template build did not write ${file}.`);
  return [name, file] as const;
});

// Tree-sitter WASM runtime and grammars: the fallback when the native addon cannot parse a file.
const wasmFiles = [
  ["web-tree-sitter", "web-tree-sitter.wasm"],
  ...["python", "go", "rust", "ruby", "java", "cpp", "php", "c"].map((language) => [
    `tree-sitter-${language}`,
    `tree-sitter-${language}.wasm`,
  ]),
  ["tree-sitter-c-sharp", "tree-sitter-c_sharp.wasm"],
  ["@tree-sitter-grammars/tree-sitter-zig", "tree-sitter-zig.wasm"],
  ["@tree-sitter-grammars/tree-sitter-kotlin", "tree-sitter-kotlin.wasm"],
].map(([pkg, file]) => {
  try {
    return [file, cliRequire.resolve(`${pkg}/${file}`)] as [string, string];
  } catch {
    fail(`Missing ${pkg}/${file}.`);
  }
});
// Grammars compiled into packages/indexer/grammars because npm has no WASM build of them.
const grammarsDir = path.join(repoRoot, "packages/indexer/grammars");
for (const file of fs.readdirSync(grammarsDir).filter((entry) => entry.endsWith(".wasm"))) {
  wasmFiles.push([file, path.join(grammarsDir, file)]);
}

// Web dashboard (`openez serve --web`): the Vite build, embedded as "web/<path>".
const webDir = path.join(repoRoot, "apps/web");
execFileSync(process.execPath, [path.join(webDir, "node_modules/vite/bin/vite.js"), "build"], {
  cwd: webDir,
  stdio: "inherit",
});
const webDist = path.join(webDir, "dist");
if (!fs.existsSync(path.join(webDist, "index.html"))) fail(`Web build did not write ${webDist}.`);
const webFiles = (fs.readdirSync(webDist, { recursive: true }) as string[])
  .map((relative) => relative.split(path.sep).join("/"))
  .filter((relative) => fs.statSync(path.join(webDist, relative)).isFile())
  .sort()
  .map((relative) => [`web/${relative}`, path.join(webDist, relative)] as [string, string]);

const version = JSON.parse(fs.readFileSync(path.join(cliDir, "package.json"), "utf8")).version;
let buildId = "unknown";
try {
  buildId = execFileSync("git", ["rev-parse", "--short", "HEAD"], { encoding: "utf8" }).trim();
} catch {}

const assets: Array<[string, string]> = [
  ["openez-native.node", nativeAddon],
  ["CHANGELOG.md", changelog],
  ["oxc-parser.node", oxcAddon],
  ...templates,
  ...wasmFiles,
  ...webFiles,
];

// The generated entry embeds each asset and registers its path before the CLI loads. Hook
// scripts that setup writes to ~/.openez/hooks are run by the agent as `openez <script>.mjs`,
// because the executable is the only JavaScript runtime the machine may have.
const workDir = path.join(cliDir, ".binary-build");
fs.mkdirSync(workDir, { recursive: true });
const entry = path.join(workDir, "entry.ts");
fs.writeFileSync(
  entry,
  `// Generated by apps/cli/scripts/build-binary.ts; do not edit.
import { pathToFileURL } from "node:url";
import { isMainThread, workerData } from "node:worker_threads";

import { registerEmbeddedAssets } from "../../../packages/config/src/embedded";
${assets.map(([, file], index) => `import asset${index} from ${JSON.stringify(file)} with { type: "file" };`).join("\n")}

registerEmbeddedAssets({
  version: ${JSON.stringify(version)},
  files: {
${assets.map(([name], index) => `    ${JSON.stringify(name)}: asset${index},`).join("\n")}
  },
});

const script = process.argv[2];
if (!isMainThread && workerData?.openezParseWorker) {
  // The indexer's parse pool re-enters this entry (Bun.main) so each worker has the assets above.
  await import("../../../packages/indexer/src/parse-worker");
} else if (script && /\\.m?js$/.test(script) && !script.startsWith("-")) {
  await import(pathToFileURL(script).href);
} else {
  await import("../src/cli");
}
`,
);

fs.mkdirSync(path.dirname(outfile), { recursive: true });
execFileSync(
  process.execPath,
  [
    // --aot: `bun compile` (Bun 1.5+) compiles to machine code ahead of time instead of shipping a JIT.
    // Agent hook scripts are .mjs files on disk run as `openez <script>.mjs`, so allow code from disk.
    ...(process.argv.includes("--aot")
      ? ["compile", "--aot-allow-code-from-disk"]
      : ["build", "--compile"]),
    // Bun 1.5 executables are ~50% bigger; --trim drops unused runtime parts and keeps them at the 1.4 size.
    // A removed API throws ERR_FEATURE_REMOVED at run time. Bun 1.4 ignores the flag.
    "--trim",
    `--target=${bunTarget}`,
    "--define",
    `__OPENEZ_BUILD_ID__=${JSON.stringify(buildId)}`,
    entry,
    "--outfile",
    outfile,
  ],
  { cwd: repoRoot, stdio: "inherit" },
);
const sizeMb = fs.statSync(outfile).size / 1024 / 1024;
console.log(`Built ${path.relative(repoRoot, outfile)} (${sizeMb.toFixed(1)} MB, ${target}).`);
