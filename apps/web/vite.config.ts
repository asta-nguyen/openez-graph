import { readFileSync } from "fs";
import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import { TanStackRouterVite } from "@tanstack/router-plugin/vite";
import path from "path";

// The API server started by `pnpm dev:api` writes its per-process token here (see
// src/server/start.ts). Inject it into the dev index.html the same way the API server does for
// the built dashboard, so the client can send it with every /api request.
const devTokenFile = path.resolve(__dirname, "node_modules/.openez-dev-token");

function openezDevToken(): Plugin {
  return {
    name: "openez-dev-token",
    apply: "serve",
    transformIndexHtml() {
      let token = "";
      try {
        token = readFileSync(devTokenFile, "utf-8").trim();
      } catch {
        // API server not started yet: the page loads, API calls get 403 until a reload.
      }
      if (!/^[0-9a-f]{64}$/.test(token)) return [];
      return [{ tag: "meta", attrs: { name: "openez-token", content: token }, injectTo: "head" }];
    },
  };
}

export default defineConfig({
  plugins: [TanStackRouterVite(), react(), openezDevToken()],
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "./src"),
    },
  },
  server: {
    port: 5173,
    proxy: {
      "/api": {
        target: "http://localhost:11368",
        changeOrigin: true,
      },
    },
  },
});
