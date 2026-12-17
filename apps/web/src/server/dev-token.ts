import { mkdirSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";

// Helpers for the dev-only token hand-off between `pnpm dev:api` (src/server/start.ts) and the
// Vite dev server (vite.config.ts). Kept free of Vite and Hono imports so both sides and the
// tests can load it.

const LOOPBACK_DEV_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

/**
 * Whether a Vite `server.host` value keeps the dev server on loopback. `undefined` is Vite's
 * default (localhost); `true`, "0.0.0.0", "::" or a LAN address expose it to the network.
 */
export function isLoopbackDevHost(host: string | boolean | undefined): boolean {
  if (host === undefined) return true;
  if (typeof host !== "string") return false;
  const name = host.trim().toLowerCase();
  return LOOPBACK_DEV_HOSTS.has(name) || /^127(\.\d{1,3}){3}$/.test(name);
}

/**
 * Writes the token to `file` so that only the current user can read it. Any existing entry is
 * removed first (a symlink is removed, not followed), then the file is created exclusively with
 * mode 0600, so neither an old file's wider mode nor a planted symlink is reused.
 */
export function writeDevTokenFile(file: string, token: string): void {
  mkdirSync(path.dirname(file), { recursive: true });
  try {
    unlinkSync(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  writeFileSync(file, token, { flag: "wx", mode: 0o600 });
}
