import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "bun:test";

import { registerEmbeddedAssets } from "../packages/config/src/embedded";
import { createWebServer, getWebToken, injectWebToken } from "../apps/web/src/server/index";
import { closeRegistryDb as closeWebRegistryDb } from "../apps/web/src/server/sqlite";
import { closeAllWorkspaceDbs, closeRegistryDb } from "../packages/db/src/sqlite";
import { WEB_ORIGIN, webRequest } from "./helpers/web-request";

let tempDir: string;
let previousRegistryDbPath: string | undefined;
const app = createWebServer({ port: 11368, dev: false });
const memory = JSON.stringify({ title: "Decision", content: "Injected" });

beforeAll(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "openez-web-security-"));
  previousRegistryDbPath = process.env.AI_MEMORY_REGISTRY_DB_PATH;
  process.env.AI_MEMORY_REGISTRY_DB_PATH = path.join(tempDir, "registry.sqlite");
  closeRegistryDb();
  closeWebRegistryDb();
  closeAllWorkspaceDbs();
});

afterAll(() => {
  closeAllWorkspaceDbs();
  closeWebRegistryDb();
  closeRegistryDb();
  fs.rmSync(tempDir, { recursive: true, force: true });
  if (previousRegistryDbPath === undefined) delete process.env.AI_MEMORY_REGISTRY_DB_PATH;
  else process.env.AI_MEMORY_REGISTRY_DB_PATH = previousRegistryDbPath;
});

describe("host check (DNS rebinding)", () => {
  it("rejects a foreign host name on the server's port", async () => {
    const response = await app.request("http://evil.example:11368/api/workspaces", {
      headers: { "X-Openez-Token": getWebToken() },
    });
    expect(response.status).toBe(403);
  });

  it("rejects a loopback host with another port", async () => {
    for (const url of ["http://127.0.0.1:9999/api/workspaces", "http://localhost/api/workspaces"]) {
      const response = await app.request(url, { headers: { "X-Openez-Token": getWebToken() } });
      expect(response.status).toBe(403);
    }
    const spoofed = await webRequest(app, "/api/workspaces", {
      headers: { Host: "127.0.0.1:5173" },
    });
    expect(spoofed.status).toBe(403);
  });

  it("accepts every loopback name with the server's own port", async () => {
    for (const host of ["127.0.0.1:11368", "localhost:11368", "[::1]:11368"]) {
      const response = await webRequest(app, "/api/workspaces", { headers: { Host: host } });
      expect(response.status).toBe(200);
    }
  });
});

describe("origin check on writes (CSRF)", () => {
  it("rejects a write from another site's page", async () => {
    const response = await webRequest(app, "/api/memories", {
      method: "POST",
      headers: { "Content-Type": "text/plain", Origin: "https://evil.example" },
      body: memory,
    });
    expect(response.status).toBe(403);
  });

  it("rejects a write from another local port", async () => {
    const response = await webRequest(app, "/api/memories", {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: "http://127.0.0.1:3000" },
      body: memory,
    });
    expect(response.status).toBe(403);
  });

  it("rejects a write with neither Origin nor Referer", async () => {
    const response = await app.request(`${WEB_ORIGIN}/api/memories`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Openez-Token": getWebToken() },
      body: memory,
    });
    expect(response.status).toBe(403);
  });

  it("accepts a write whose Referer is the dashboard page", async () => {
    const response = await app.request(`${WEB_ORIGIN}/api/workspaces/nope/pin`, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        "X-Openez-Token": getWebToken(),
        Referer: `${WEB_ORIGIN}/workspaces`,
      },
      body: JSON.stringify({ pinned: true }),
    });
    expect(response.status).toBe(404);
  });

  it("accepts the Vite dev server's origin only in dev mode", async () => {
    const write = (server: ReturnType<typeof createWebServer>) =>
      webRequest(server, "/api/workspaces/nope/pin", {
        method: "PATCH",
        headers: { "Content-Type": "application/json", Origin: "http://localhost:5173" },
        body: JSON.stringify({ pinned: true }),
      });
    expect((await write(app)).status).toBe(403);
    const dev = createWebServer({ port: 11368, dev: true });
    expect((await write(dev)).status).toBe(404);
    // Creating the dev server must not loosen the checks of the one created before it.
    expect((await write(app)).status).toBe(403);
  });

  it("keeps each server's own port when another server is created", async () => {
    const other = createWebServer({ port: 11400, dev: false });
    expect((await webRequest(other, "/api/workspaces", {}, 11400)).status).toBe(200);
    expect((await webRequest(other, "/api/workspaces")).status).toBe(403);
    expect((await webRequest(app, "/api/workspaces")).status).toBe(200);
    expect((await webRequest(app, "/api/workspaces", {}, 11400)).status).toBe(403);
  });

  it("answers CORS preflights only for the dashboard's own origin", async () => {
    const preflight = (origin: string) =>
      app.request(`${WEB_ORIGIN}/api/memories`, {
        method: "OPTIONS",
        headers: {
          Origin: origin,
          "Access-Control-Request-Method": "POST",
          "Access-Control-Request-Headers": "content-type,x-openez-token",
        },
      });
    const own = await preflight(WEB_ORIGIN);
    expect(own.headers.get("access-control-allow-origin")).toBe(WEB_ORIGIN);
    const foreign = await preflight("https://evil.example");
    expect(foreign.headers.get("access-control-allow-origin")).toBeNull();
  });
});

describe("page token", () => {
  it("rejects reads and writes without the token", async () => {
    const read = await app.request(`${WEB_ORIGIN}/api/workspaces`);
    expect(read.status).toBe(403);
    const write = await app.request(`${WEB_ORIGIN}/api/memories`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: WEB_ORIGIN },
      body: memory,
    });
    expect(write.status).toBe(403);
  });

  it("rejects a wrong token", async () => {
    const token = getWebToken();
    const wrong = (token[0] === "a" ? "b" : "a") + token.slice(1);
    for (const value of [wrong, token.slice(1), `${token}0`]) {
      const response = await webRequest(app, "/api/workspaces", {
        headers: { "X-Openez-Token": value },
      });
      expect(response.status).toBe(403);
    }
  });

  it("accepts the correct token", async () => {
    const response = await webRequest(app, "/api/workspaces");
    expect(response.status).toBe(200);
  });

  it("is a 64-character hex string", () => {
    expect(getWebToken()).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe("dashboard page", () => {
  it("injects the token into index.html", () => {
    const html = injectWebToken("<html><head><title>x</title></head><body></body></html>");
    expect(html).toContain(`<meta name="openez-token" content="${getWebToken()}" /></head>`);
  });

  it("serves index.html with the token and assets without it", async () => {
    const webDir = path.join(tempDir, "web");
    fs.mkdirSync(webDir, { recursive: true });
    const indexFile = path.join(webDir, "index.html");
    const assetFile = path.join(webDir, "app.js");
    fs.writeFileSync(indexFile, "<!doctype html><html><head></head><body></body></html>");
    fs.writeFileSync(assetFile, "console.log(1);");

    const key = "__OPENEZ_EMBEDDED__";
    const previous = (globalThis as Record<string, unknown>)[key];
    registerEmbeddedAssets({
      version: "test",
      files: { "web/index.html": indexFile, "web/assets/app.js": assetFile },
    });
    try {
      const served = createWebServer({ port: 11368, dev: false });

      for (const page of ["/", "/workspaces"]) {
        const response = await served.request(`${WEB_ORIGIN}${page}`);
        expect(response.status).toBe(200);
        expect(response.headers.get("cache-control")).toBe("no-store");
        expect(await response.text()).toContain(
          `<meta name="openez-token" content="${getWebToken()}" />`,
        );
      }

      const asset = await served.request(`${WEB_ORIGIN}/assets/app.js`);
      expect(asset.status).toBe(200);
      expect(await asset.text()).toBe("console.log(1);");

      const rebound = await served.request("http://evil.example:11368/");
      expect(rebound.status).toBe(403);
    } finally {
      (globalThis as Record<string, unknown>)[key] = previous;
    }
  });
});

describe("memory save limits", () => {
  const save = (body: unknown) =>
    webRequest(app, "/api/memories", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });

  it("applies the memory_write limits to a note saved in the web UI", async () => {
    const longTitle = await save({ title: "t".repeat(201), content: "ok" });
    expect(longTitle.status).toBe(400);
    expect((await longTitle.json()).error).toContain("title must be at most 200 characters");

    const commaTag = await save({ title: "ok", content: "ok", tags: ["a,b"] });
    expect(commaTag.status).toBe(400);
    expect((await commaTag.json()).error).toContain("tags must not contain commas");

    const notList = await save({ title: "ok", content: "ok", tags: "a,b" });
    expect(notList.status).toBe(400);
  });
});
