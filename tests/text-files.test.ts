/**
 * Markup, templates, project files and scripts with no grammar here are kept
 * searchable as plain text: found by the scanner on both scan paths, cut into
 * line windows, and returned by search with their line numbers.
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
} from "../packages/db/src/sqlite";
import { ensureGraphReady } from "../packages/indexer/src/graph-service";
import { indexWorkspace } from "../packages/indexer/src/index-workspace";
import { inferDocumentKind } from "../packages/indexer/src/languages";
import { getParserForPath } from "../packages/indexer/src/parsers";
import { scanWorkspaceFiles } from "../packages/indexer/src/scanner";
import { rmTempDir } from "./helpers/temp-cleanup";

// One file per type, each holding a word found nowhere else.
const FILES: Record<string, string> = {
  "web/index.html": "<html>\n<body>\n<h1>alphaheading</h1>\n</body>\n</html>\n",
  "web/legacy.htm": "<p>betaparagraph</p>\n",
  "web/App.vue": "<template>\n  <div>gammatemplate</div>\n</template>\n",
  "web/Card.svelte": "<script>\n  let deltacount = 0;\n</script>\n",
  "Shop/Pages/Cart.razor": '@page "/cart"\n<h3>epsiloncart</h3>\n',
  "Shop/Views/Home.cshtml": "@model HomeModel\n<p>zetahome</p>\n",
  "Shop/MainWindow.xaml":
    '<Window x:Class="Shop.MainWindow">\n  <Button Content="etabutton" />\n</Window>\n',
  "Shop/Shop.csproj":
    '<Project Sdk="Microsoft.NET.Sdk">\n  <PackageReference Include="ThetaPackage" />\n</Project>\n',
  "pom.xml": "<project>\n  <artifactId>iotaartifact</artifactId>\n</project>\n",
  "build.gradle": "dependencies {\n  implementation 'kappa:lambdalib:1.0'\n}\n",
  "api/order.proto": 'syntax = "proto3";\nmessage MuOrder {\n  string id = 1;\n}\n',
  "scripts/deploy.sh": "#!/bin/sh\necho nudeploy\n",
  "scripts/setup.bash": "#!/bin/bash\necho xisetup\n",
  Dockerfile: "FROM node:22\nRUN echo omicronimage\n",
  "docker/worker.dockerfile": "FROM alpine\nRUN echo piworker\n",
  // Two windows: the second one opens with blank lines, which are trimmed,
  // so its text starts on line 84.
  "web/long.html": `${"<p>filler</p>\n".repeat(80)}\n\n\n<p>rholongpage</p>\n<p>end</p>\n`,
};

describe("plain text file types", () => {
  let registryRoot: string;
  let workspaceRoot: string;

  beforeEach(() => {
    registryRoot = fs.mkdtempSync(path.join(os.tmpdir(), "openez-text-reg-"));
    workspaceRoot = fs.mkdtempSync(path.join(os.tmpdir(), "openez-text-ws-"));
    process.env.AI_MEMORY_REGISTRY_DB_PATH = path.join(registryRoot, "registry.sqlite");
    process.env.EMBEDDING_PROVIDER = "none";
    closeRegistryDb();
    closeAllWorkspaceDbs();
    for (const [file, content] of Object.entries(FILES)) {
      fs.mkdirSync(path.dirname(path.join(workspaceRoot, file)), { recursive: true });
      fs.writeFileSync(path.join(workspaceRoot, file), content);
    }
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

  it("are read by the text parser, not as one whole-file chunk", () => {
    for (const file of Object.keys(FILES)) {
      expect(inferDocumentKind(file).kind).toBe("code");
      expect(getParserForPath(file).name).toBe("text");
    }
    // Only the exact name matches; other extension-less files stay out.
    expect(getParserForPath("Dockerfiles").name).toBe("fallback");
    // An unmapped extension whose name matches a text language stays plain text.
    expect(getParserForPath("notes.shell").name).toBe("fallback");
  });

  it("are found by the native scanner and by the fallback scan", async () => {
    const expected = Object.keys(FILES).sort();
    fs.writeFileSync(path.join(workspaceRoot, "README"), "no extension\n");
    const native = await scanWorkspaceFiles({ rootPath: workspaceRoot });
    process.env.OPENEZ_NATIVE = "0";
    const fallback = await scanWorkspaceFiles({ rootPath: workspaceRoot });
    expect(native.map((f) => f.relativePath).sort()).toEqual(expected);
    expect(fallback.map((f) => f.relativePath).sort()).toEqual(expected);
  });

  it("are searchable with their line numbers", async () => {
    const workspace = await createRegistryRepository().ensureWorkspace({
      rootPath: workspaceRoot,
    });
    await indexWorkspace({ workspaceId: workspace.id });
    const search = async (text: string) =>
      (
        await codeQuery({
          workspaceId: workspace.id,
          query: text,
          recordMetrics: false,
          ensureGraph: ensureGraphReady,
        })
      ).sources ?? [];

    const cases: Array<[string, string, number?]> = [
      ["alphaheading", "web/index.html"],
      ["gammatemplate", "web/App.vue"],
      ["epsiloncart", "Shop/Pages/Cart.razor"],
      ["zetahome", "Shop/Views/Home.cshtml"],
      ["etabutton", "Shop/MainWindow.xaml"],
      ["ThetaPackage", "Shop/Shop.csproj"],
      ["iotaartifact", "pom.xml"],
      ["lambdalib", "build.gradle"],
      ["MuOrder", "api/order.proto"],
      ["nudeploy", "scripts/deploy.sh"],
      ["omicronimage", "Dockerfile"],
      ["rholongpage", "web/long.html", 84],
    ];
    for (const [word, file, line = 1] of cases) {
      const hit = (await search(word)).find((source) => source.path === file);
      expect({ word, path: hit?.path, startLine: hit?.startLine }).toEqual({
        word,
        path: file,
        startLine: line,
      });
    }
  });
});
