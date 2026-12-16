/**
 * Files embedded in a standalone `openez` executable (`bun build --compile`). The build entry
 * (apps/cli/scripts/compiled-entry.ts) imports them with `{ type: "file" }` and records their
 * paths here before the CLI starts. Outside such a build nothing is registered and every lookup
 * returns null, so the normal node_modules and dist/ resolution applies.
 */
export interface EmbeddedAssets {
  version: string;
  /** Asset name (for example "template.sqlite" or "oxc-parser.node") to its embedded path. */
  files: Record<string, string>;
}

const KEY = "__OPENEZ_EMBEDDED__";

export function registerEmbeddedAssets(assets: EmbeddedAssets): void {
  (globalThis as Record<string, unknown>)[KEY] = assets;
}

export function getEmbeddedAssets(): EmbeddedAssets | null {
  return ((globalThis as Record<string, unknown>)[KEY] as EmbeddedAssets | undefined) ?? null;
}

/** True when running as a standalone executable, where process.execPath is openez itself. */
export function isStandaloneExecutable(): boolean {
  return getEmbeddedAssets() !== null;
}

export function getEmbeddedFile(name: string): string | null {
  return getEmbeddedAssets()?.files[name] ?? null;
}
