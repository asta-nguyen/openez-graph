import { createAndStartMcpServer } from "@openez-graph/mcp";

declare const __OPENEZ_BUILD_ID__: string;

// tsup defines the build id at bundle time; a source run (`bun src/cli.ts serve --mcp`) has none.
const buildId = typeof __OPENEZ_BUILD_ID__ === "string" ? __OPENEZ_BUILD_ID__ : undefined;

export async function startMcpServer(defaultPath: string | undefined, version: string) {
  await createAndStartMcpServer({ defaultPath, version, build: buildId });
}
