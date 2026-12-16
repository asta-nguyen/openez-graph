import { defineConfig } from "tsup";
import { cpSync, existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import path from "node:path";

function getBuildId() {
  try {
    const sha = execFileSync("git", ["rev-parse", "--short", "HEAD"], { encoding: "utf8" }).trim();
    const dirty = execFileSync("git", ["status", "--porcelain"], { encoding: "utf8" }).trim();
    return `${sha}${dirty ? "-dirty" : ""}`;
  } catch {
    return "unknown";
  }
}

export default defineConfig({
  entry: {
    cli: "src/cli.ts",
    // Separate entry so the indexer can spawn it as a Worker from dist/.
    "parse-worker": "../../packages/indexer/src/parse-worker.ts",
  },
  format: ["cjs"],
  target: "node20",
  platform: "node",
  outDir: "dist",
  clean: true,
  sourcemap: false,
  minify: false,
  splitting: false,
  define: { __OPENEZ_BUILD_ID__: JSON.stringify(getBuildId()) },
  // Native modules + wasm binaries must remain external — they resolve from node_modules at runtime.
  external: [
    "bun:sqlite",
    "@openez-graph/native",
    "web-tree-sitter",
    "tree-sitter-python",
    "tree-sitter-cpp",
    "tree-sitter-c-sharp",
    "tree-sitter-go",
    "tree-sitter-rust",
    "tree-sitter-ruby",
    "tree-sitter-java",
    "oxc-parser",
    "@oxc-parser/binding-darwin-arm64",
    "@oxc-parser/binding-darwin-x64",
    "@oxc-parser/binding-linux-x64-gnu",
    "@oxc-parser/binding-linux-arm64-gnu",
    "@oxc-parser/binding-win32-x64-msvc",
  ],
  // Bundle everything else (workspace packages + npm deps)
  noExternal: [
    "@openez-graph/config",
    "@openez-graph/core",
    "@openez-graph/db",
    "@openez-graph/indexer",
    "@openez-graph/mcp",
    "@openez-graph/web",
    "@modelcontextprotocol/sdk",
    "chokidar",
    "commander",
    "smol-toml",
    "jsonc-parser",
    "zod",
    "fast-glob",
    "github-slugger",
    "ts-morph",
    "gpt-tokenizer",
    "drizzle-orm",
    "dotenv",
    "openai",
    "ollama",
  ],
  banner: {
    js: "#!/usr/bin/env bun",
  },
  onSuccess: async () => {
    // Copy frontend dist into CLI dist/web for bundled web serving
    const webDist = path.resolve(__dirname, "../web/dist");
    const cliWebDist = path.resolve(__dirname, "dist/web");
    if (existsSync(webDist)) {
      mkdirSync(path.dirname(cliWebDist), { recursive: true });
      cpSync(webDist, cliWebDist, { recursive: true });
      console.log("✓ Copied frontend dist → dist/web");
    } else {
      console.log("⚠ Frontend dist not found — run 'pnpm --filter @openez-graph/web build' first");
    }

    // Copy vendored tree-sitter grammars (no npm WASM build) next to the bundle
    const grammarsDir = path.resolve(__dirname, "../../packages/indexer/grammars");
    if (existsSync(grammarsDir)) {
      const grammarsDest = path.resolve(__dirname, "dist/grammars");
      mkdirSync(grammarsDest, { recursive: true });
      for (const file of readdirSync(grammarsDir).filter((entry) => entry.endsWith(".wasm"))) {
        cpSync(path.join(grammarsDir, file), path.join(grammarsDest, file));
      }
      console.log("✓ Copied vendored grammars → dist/grammars");
    }

    // Copy CHANGELOG.md into dist for bundled changelog serving
    const changelogSrc = path.resolve(__dirname, "../../CHANGELOG.md");
    const changelogDest = path.resolve(__dirname, "dist/CHANGELOG.md");
    if (existsSync(changelogSrc)) {
      cpSync(changelogSrc, changelogDest);
      console.log("✓ Copied CHANGELOG.md → dist/CHANGELOG.md");
    }

    // Copy every available native .node binary + the index.js platform picker
    // into dist so it resolves without node_modules
    const nativeDir = path.resolve(__dirname, "../../packages/native");
    const nativeBinaries = readdirSync(nativeDir).filter((entry) =>
      /^index\.[^.]+\.node$/.test(entry),
    );
    if (nativeBinaries.length > 0) {
      const nativeDest = path.resolve(__dirname, "dist/native");
      mkdirSync(nativeDest, { recursive: true });
      for (const binary of nativeBinaries) {
        cpSync(path.join(nativeDir, binary), path.join(nativeDest, binary));
      }
      cpSync(path.join(nativeDir, "index.js"), path.join(nativeDest, "index.js"));
      // Create node_modules/@openez-graph/native/package.json so require resolves from dist
      mkdirSync(path.resolve(__dirname, "dist/node_modules/@openez-graph/native"), {
        recursive: true,
      });
      writeFileSync(
        path.resolve(__dirname, "dist/node_modules/@openez-graph/native/package.json"),
        JSON.stringify(
          {
            name: "@openez-graph/native",
            version: "0.1.0",
            main: "../../../native/index.js",
          },
          null,
          2,
        ),
      );
      console.log(`✓ Copied ${nativeBinaries.join(", ")} + loader → dist/native/`);
    } else {
      console.log("⚠ No native .node binaries found — CLI will use WASM/regex fallbacks");
    }

    // Build SQLite template databases and copy into dist.
    // Templates pre-create the full schema so `openez init` copies a file
    // instead of running ~20 CREATE TABLE/INDEX statements (~700ms saved).
    const templateScript = path.resolve(__dirname, "../../packages/db/scripts/build-template.ts");
    if (existsSync(templateScript)) {
      try {
        execFileSync("bun", [templateScript], {
          stdio: "pipe",
          cwd: path.resolve(__dirname, "../.."),
        });
        const dbDir = path.resolve(__dirname, "../../packages/db");
        for (const tmpl of ["template.sqlite", "registry-template.sqlite"]) {
          const src = path.join(dbDir, tmpl);
          if (existsSync(src)) {
            cpSync(src, path.resolve(__dirname, "dist", tmpl));
            console.log(`✓ Copied ${tmpl} → dist/${tmpl}`);
          }
        }
      } catch (e) {
        console.log("⚠ Template build failed — runtime DDL fallback will be used");
      }
    }
  },
});
