/**
 * Vue, Svelte and Astro single-file components: their script blocks are
 * parsed for symbols, imports and calls with the real file's line numbers,
 * calls link into the graph in both directions (component ↔ TS/JS module),
 * and the markup around the scripts stays searchable text.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "bun:test";

import { codeQuery } from "../packages/core/src/retrieval";
import {
  closeAllWorkspaceDbs,
  closeRegistryDb,
  createRegistryRepository,
  createWorkspaceRepository,
} from "../packages/db/src/sqlite";
import { ensureGraphReady } from "../packages/indexer/src/graph-service";
import { indexWorkspace } from "../packages/indexer/src/index-workspace";
import { inferDocumentKind } from "../packages/indexer/src/languages";
import {
  extractScriptBlocks,
  getParserForPath,
  parseDocument,
} from "../packages/indexer/src/parsers";
import { scanWorkspaceFiles } from "../packages/indexer/src/scanner";
import { rmTempDir } from "./helpers/temp-cleanup";

const FIXTURE_DIR = path.join(import.meta.dir, "fixtures", "component-files");
const COMPONENT_FILES = [
  "src/components/Counter.svelte",
  "src/components/TodoList.vue",
  "src/layouts/Layout.astro",
  "src/pages/index.astro",
];

function parse(relativePath: string, content: string) {
  return parseDocument({
    relativePath,
    absolutePath: `/workspace/${relativePath}`,
    content,
    targetTokens: 400,
    overlapTokens: 0,
  });
}

/** The code of each block, as the file holds it. */
function blockTexts(content: string, language: string): string[] {
  return extractScriptBlocks(content, language).map((block) =>
    content.slice(block.start, block.end).trim(),
  );
}

describe("component script blocks", () => {
  it("finds Vue script and script setup blocks with their dialect", () => {
    const content = [
      "<template><div /></template>",
      '<script lang="ts">export const a = 1;</script>',
      '<script setup lang="tsx" generic="T extends Map<string, number>">const b = 2;</script>',
      "<script>const c = 3;</script>",
    ].join("\n");
    const blocks = extractScriptBlocks(content, "vue");
    expect(blocks.map((block) => block.lang)).toEqual(["ts", "tsx", "js"]);
    expect(blockTexts(content, "vue")).toEqual([
      "export const a = 1;",
      "const b = 2;",
      "const c = 3;",
    ]);
  });

  it("skips external, data and other-language scripts, comments and styles", () => {
    const content = [
      '<script src="./vendor.js"></script>',
      '<script type="application/ld+json">{"a": 1}</script>',
      '<script lang="coffee">square = (x) -> x * x</script>',
      '<script src="./self-closing.js" />',
      "<!-- <script>function ghost() {}</script> -->",
      '<style>.a::after { content: "<script>"; }</style>',
      '<script type="module">const kept = 1;</script>',
      '<script type="text/typescript">const typed: number = 1;</script>',
    ].join("\n");
    const blocks = extractScriptBlocks(content, "svelte");
    expect(blocks.map((block) => block.lang)).toEqual(["js", "ts"]);
    expect(blockTexts(content, "svelte")).toEqual(["const kept = 1;", "const typed: number = 1;"]);
  });

  it("takes only top-level scripts in Vue and Svelte, any script in Astro", () => {
    const vue = [
      "<template>",
      '  <template v-if="a"><p>nested</p></template>',
      "</template>",
      "<script>const top = 1;</script>",
      "<docs>",
      "<script>function fromDocs() {}</script>",
      "</docs>",
    ].join("\n");
    expect(blockTexts(vue, "vue")).toEqual(["const top = 1;"]);

    const svelte = [
      "<svelte:head>",
      "  <script>window.analytics = 1;</script>",
      "</svelte:head>",
      "<div>{count<limit ? 'low' : 'high'}</div>",
      "<script>let count = 0;</script>",
    ].join("\n");
    expect(blockTexts(svelte, "svelte")).toEqual(["let count = 0;"]);

    const astro = "<div>\n  <script>const nested = 1;</script>\n</div>\n";
    expect(blockTexts(astro, "astro")).toEqual(["const nested = 1;"]);
  });

  it("reads Astro frontmatter as TypeScript, then its script tags", () => {
    const content = [
      "---",
      'const html = "<script>not a tag</script>";',
      "---",
      "<p>{html}</p>",
      "<script>const client = 1;</script>",
    ].join("\n");
    expect(blockTexts(content, "astro")).toEqual([
      'const html = "<script>not a tag</script>";',
      "const client = 1;",
    ]);
    expect(extractScriptBlocks(content, "astro").map((block) => block.lang)).toEqual(["ts", "ts"]);
    // A `---` line elsewhere is not frontmatter.
    expect(extractScriptBlocks("<p>a</p>\n---\nconst x = 1;\n---\n", "astro")).toEqual([]);
  });
});

describe("component parsing", () => {
  it("uses the component parser for .vue, .svelte and .astro", () => {
    for (const [file, language] of [
      ["App.vue", "vue"],
      ["Card.svelte", "svelte"],
      ["index.astro", "astro"],
    ]) {
      expect(inferDocumentKind(file)).toEqual({
        kind: "code",
        language,
        extension: path.extname(file),
      });
      expect(getParserForPath(file).name).toBe("component");
    }
  });

  it("keeps the real file's line numbers for symbols, calls and chunks", async () => {
    const content = fs.readFileSync(path.join(FIXTURE_DIR, "src/components/TodoList.vue"), "utf8");
    const parsed = await parse("src/components/TodoList.vue", content);
    expect(parsed.language).toBe("vue");
    expect(
      parsed.definedSymbols.map(({ name, exported, startLine, endLine }) => ({
        name,
        exported,
        startLine,
        endLine,
      })),
    ).toEqual([
      // The component itself, which the default import of TodoList.vue names.
      { name: "TodoList", exported: true, startLine: 1, endLine: 30 },
      { name: "countOpen", exported: true, startLine: 9, endLine: 11 },
      { name: "addItem", exported: false, startLine: 20, endLine: 23 },
    ]);
    expect(parsed.importPaths).toEqual(["vue", "@/utils"]);
    expect(parsed.exportBindings).toEqual([
      { name: "countOpen", kind: "local", local: "countOpen" },
      { name: "default", kind: "local", local: "TodoList" },
    ]);
    const addItemCalls = parsed.callExpressions
      .filter((call) => call.callerName === "addItem")
      .map((call) => call.calleeName);
    expect(addItemCalls).toContain("formatTitle");
    expect(addItemCalls).toContain("countOpen");
    // Call offsets point into the real file.
    const formatCall = parsed.callExpressions.find((call) => call.calleeName === "formatTitle");
    expect(content.slice(formatCall!.start, formatCall!.start! + "formatTitle".length)).toBe(
      "formatTitle",
    );

    const ranges = parsed.chunks.map((chunk) => [chunk.metadata.startLine, chunk.metadata.endLine]);
    // Symbol chunks, the script's top-level statement, then the template and
    // the style block as text. Script tag lines belong to no chunk.
    expect(ranges).toEqual([
      [9, 11],
      [20, 23],
      [18, 18],
      [1, 6],
      [26, 30],
    ]);
    for (const chunk of parsed.chunks) expect(chunk.metadata.language).toBe("vue");
  });

  it("merges Svelte module and instance scripts", async () => {
    const content = fs.readFileSync(
      path.join(FIXTURE_DIR, "src/components/Counter.svelte"),
      "utf8",
    );
    const parsed = await parse("src/components/Counter.svelte", content);
    expect(parsed.definedSymbols.map((symbol) => [symbol.name, symbol.startLine])).toEqual([
      ["Counter", 1],
      ["clamp", 2],
      ["increment", 12],
    ]);
    expect(
      parsed.callExpressions
        .filter((call) => call.callerName === "increment")
        .map((call) => call.calleeName)
        .sort(),
    ).toEqual(["String", "clamp", "slugify"]);
    // The commented-out script is markup text, not a symbol.
    expect(parsed.definedSymbols.some((symbol) => symbol.name === "ghost")).toBe(false);
  });

  it("keeps broken scripts searchable and line numbers right in CRLF files", async () => {
    // A syntax error loses that block's symbols but not its text.
    const broken =
      "<template>\r\n  <p>😀 héllo</p>\r\n</template>\r\n<script setup>\r\nfunction ok() {}\r\nconst x = ;\r\n</script>\r\n";
    const parsedBroken = await parse("Broken.vue", broken);
    expect(parsedBroken.definedSymbols.map((symbol) => symbol.name)).toEqual(["Broken"]);
    expect(
      parsedBroken.chunks.map((chunk) => [chunk.metadata.startLine, chunk.metadata.endLine]),
    ).toEqual([
      [5, 6],
      [1, 3],
    ]);

    // An unclosed script stays plain text.
    const unclosed = await parse(
      "Unclosed.vue",
      "<template><p>a</p></template>\n<script>\nfunction lost() {}\n",
    );
    expect(unclosed.definedSymbols.map((symbol) => symbol.name)).toEqual(["Unclosed"]);
    expect(unclosed.chunks.map((chunk) => chunk.content)).toEqual([
      "<template><p>a</p></template>\n<script>\nfunction lost() {}",
    ]);

    // Emoji and CRLF before a script do not shift its lines or call offsets.
    const crlf =
      "<template>\r\n  <p>😀😀 ünïcode</p>\r\n</template>\r\n<script>\r\nfunction a() {\r\n  b();\r\n}\r\nfunction b() {}\r\n</script>\r\n";
    const parsedCrlf = await parse("Crlf.vue", crlf);
    expect(
      parsedCrlf.definedSymbols
        .filter((symbol) => symbol.name !== "Crlf")
        .map((symbol) => [symbol.name, symbol.startLine, symbol.endLine]),
    ).toEqual([
      ["a", 5, 7],
      ["b", 8, 8],
    ]);
    const call = parsedCrlf.callExpressions.find((entry) => entry.calleeName === "b")!;
    expect(crlf.slice(call.start, call.start! + 1)).toBe("b");
  });

  it("keeps a template-only component as searchable text", async () => {
    const parsed = await parse("Banner.vue", "<template>\n  <p>chibanner</p>\n</template>\n");
    expect(parsed.parser).toBe("component");
    expect(parsed.definedSymbols.map((symbol) => symbol.name)).toEqual(["Banner"]);
    expect(parsed.chunks.map((chunk) => chunk.content)).toEqual([
      "<template>\n  <p>chibanner</p>\n</template>",
    ]);
  });
});

describe("component files in a workspace", () => {
  let registryRoot: string;
  let workspaceRoot: string;

  beforeEach(() => {
    registryRoot = fs.mkdtempSync(path.join(os.tmpdir(), "openez-sfc-reg-"));
    workspaceRoot = fs.mkdtempSync(path.join(os.tmpdir(), "openez-sfc-ws-"));
    process.env.AI_MEMORY_REGISTRY_DB_PATH = path.join(registryRoot, "registry.sqlite");
    process.env.EMBEDDING_PROVIDER = "none";
    closeRegistryDb();
    closeAllWorkspaceDbs();
    fs.cpSync(FIXTURE_DIR, workspaceRoot, { recursive: true });
  });

  afterEach(() => {
    closeAllWorkspaceDbs();
    closeRegistryDb();
    rmTempDir(registryRoot);
    rmTempDir(workspaceRoot);
    delete process.env.AI_MEMORY_REGISTRY_DB_PATH;
    delete process.env.EMBEDDING_PROVIDER;
    delete process.env.OPENEZ_NATIVE;
  });

  async function indexFixture() {
    const workspace = await createRegistryRepository().ensureWorkspace({ rootPath: workspaceRoot });
    const result = await indexWorkspace({ workspaceId: workspace.id });
    await ensureGraphReady(workspace.id);
    return { workspace, result, repo: createWorkspaceRepository(workspaceRoot) };
  }

  async function edges(
    repo: ReturnType<typeof createWorkspaceRepository>,
    type: "calls" | "imports",
  ): Promise<string[]> {
    const nodeType = type === "calls" ? "symbol" : "file";
    const rows = await repo.queryRaw(
      `SELECT sf.label AS fromLabel, sf.metadata AS fromMeta,
              st.label AS toLabel, st.metadata AS toMeta
         FROM graph_edges e
         JOIN graph_nodes sf ON sf.id = e.from_node_id
         JOIN graph_nodes st ON st.id = e.to_node_id
        WHERE e.type = '${type}' AND sf.type = '${nodeType}' AND st.type = '${nodeType}'`,
    );
    return rows
      .map((row) => {
        if (type === "imports") return `${row.fromLabel} -> ${row.toLabel}`;
        const fromFile = JSON.parse(row.fromMeta as string).filePath as string;
        const toFile = JSON.parse(row.toMeta as string).filePath as string;
        return `${fromFile}#${row.fromLabel} -> ${toFile}#${row.toLabel}`;
      })
      .sort();
  }

  it("are found by the native scanner and by the fallback scan", async () => {
    const pick = (files: Array<{ relativePath: string }>) =>
      files
        .map((file) => file.relativePath)
        .filter((file) => /\.(vue|svelte|astro)$/.test(file))
        .sort();
    const native = await scanWorkspaceFiles({ rootPath: workspaceRoot });
    process.env.OPENEZ_NATIVE = "0";
    const fallback = await scanWorkspaceFiles({ rootPath: workspaceRoot });
    expect(pick(native)).toEqual(COMPONENT_FILES);
    expect(pick(fallback)).toEqual(COMPONENT_FILES);
  });

  it("link calls between components and TS/JS modules", async () => {
    const { repo } = await indexFixture();
    expect(await edges(repo, "calls")).toEqual(
      [
        // Markup: `on:click={increment}`, `@click="addItem"`, `<Layout>`.
        "src/components/Counter.svelte#Counter -> src/components/Counter.svelte#increment",
        "src/components/TodoList.vue#TodoList -> src/components/TodoList.vue#addItem",
        "src/pages/index.astro#index -> src/layouts/Layout.astro#Layout",
        "src/components/Counter.svelte#increment -> src/components/Counter.svelte#clamp",
        "src/components/Counter.svelte#increment -> src/utils.ts#slugify",
        "src/components/TodoList.vue#addItem -> src/components/TodoList.vue#countOpen",
        // Through the `@/` alias in tsconfig.json.
        "src/components/TodoList.vue#addItem -> src/utils.ts#formatTitle",
        // A JavaScript caller may reach a component's export.
        "src/legacy.js#legacyCount -> src/components/TodoList.vue#countOpen",
        "src/main.ts#mountApp -> src/components/TodoList.vue#countOpen",
        "src/pages/index.astro#announce -> src/utils.ts#formatTitle",
        "src/pages/index.astro#pageTitle -> src/utils.ts#slugify",
        "src/utils.ts#slugify -> src/utils.ts#formatTitle",
      ].sort(),
    );
    const imports = await edges(repo, "imports");
    for (const edge of [
      "src/main.ts -> src/components/TodoList.vue",
      "src/main.ts -> src/components/Counter.svelte",
      "src/legacy.js -> src/components/TodoList.vue",
      "src/components/TodoList.vue -> src/utils.ts",
      "src/components/Counter.svelte -> src/utils.ts",
      "src/pages/index.astro -> src/layouts/Layout.astro",
      "src/pages/index.astro -> src/utils.ts",
    ]) {
      expect(imports).toContain(edge);
    }
  });

  it("outline their symbols and keep markup searchable with line numbers", async () => {
    const { workspace, repo } = await indexFixture();
    const outline = await repo.getFileOutline("src/components/TodoList.vue");
    expect(outline?.symbols.map((symbol) => symbol.name)).toEqual([
      "TodoList",
      "countOpen",
      "addItem",
    ]);

    const search = async (text: string) =>
      (
        await codeQuery({
          workspaceId: workspace.id,
          query: text,
          recordMetrics: false,
          ensureGraph: ensureGraphReady,
        })
      ).sources ?? [];
    for (const [word, file, line] of [
      ["sigmatemplate", "src/components/TodoList.vue", 1],
      ["taucount", "src/components/Counter.svelte", 18],
      ["upsilonheading", "src/pages/index.astro", 9],
      ["phijson", "src/pages/index.astro", 19],
    ] as const) {
      const hit = (await search(word)).find((source) => source.path === file);
      expect({ word, path: hit?.path, startLine: hit?.startLine }).toEqual({
        word,
        path: file,
        startLine: line,
      });
    }
  });

  it("re-parses unchanged component files once after an upgrade", async () => {
    const { workspace, repo } = await indexFixture();
    // Make the index look like one from 1.10.0: no component marker, an older
    // graph build, and component files cached as text (same content hash, no
    // symbols, imports or calls).
    repo.setMeta("component_parser_version", "");
    repo.setMeta("graph_parser_versions", "old");
    for (const document of await repo.listDocuments()) {
      if (!COMPONENT_FILES.includes(document.path)) continue;
      repo.insertParsedDocument({
        documentId: document.id,
        contentHash: document.contentHash,
        symbols: "[]",
        imports: "[]",
        calls: "[]",
        calledIdentifiers: "[]",
        parserVersion: "oxc-v10",
      });
    }
    const upgraded = await indexWorkspace({ workspaceId: workspace.id });
    expect(upgraded.filesUpdated).toBe(COMPONENT_FILES.length);
    expect(repo.getMeta("component_parser_version")).toBe("component-v2");
    const again = await indexWorkspace({ workspaceId: workspace.id });
    expect(again.filesUpdated).toBe(0);
    await ensureGraphReady(workspace.id);
    const calls = await edges(repo, "calls");
    expect(calls).toContain("src/main.ts#mountApp -> src/components/TodoList.vue#countOpen");
    expect(calls).toContain("src/components/TodoList.vue#addItem -> src/utils.ts#formatTitle");
    expect(calls).toContain("src/pages/index.astro#pageTitle -> src/utils.ts#slugify");
  });
});
