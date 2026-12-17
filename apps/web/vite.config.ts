import { readFileSync } from "fs";
import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import { TanStackRouterVite } from "@tanstack/router-plugin/vite";
import path from "path";
import { isLoopbackDevHost } from "./src/server/dev-token";

// The API server started by `pnpm dev:api` writes its per-process token here (see
// src/server/start.ts). Inject it into the dev index.html the same way the API server does for
// the built dashboard, so the client can send it with every /api request.
const devTokenFile = path.resolve(__dirname, "node_modules/.openez-dev-token");

function openezDevToken(): Plugin {
  let exposed = false;
  return {
    name: "openez-dev-token",
    apply: "serve",
    configResolved(config) {
      // With `vite --host` anyone on the network can load this page, and the /api proxy rewrites
      // their requests to a loopback Host, so the token must not be handed out there.
      exposed = !isLoopbackDevHost(config.server.host);
      if (exposed) {
        config.logger.warn(
          "openez: the dev server is reachable from the network, so the API token is not " +
            "injected and /api calls will get 403. Run Vite without --host to use the API.",
        );
      }
    },
    transformIndexHtml() {
      if (exposed) return [];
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
    fs: {
      // Vite serves files under the project root, so without this rule `vite --host` would hand
      // the API token to anyone on the network at /node_modules/.openez-dev-token, and the index
      // of this repository (indexed code and memories) under .openez/. Setting `deny` replaces
      // Vite's defaults, so they are repeated here.
      deny: [
        ".env",
        ".env.*",
        "*.{crt,pem}",
        "**/.git/**",
        "**/.openez-dev-token",
        "**/.openez/**",
      ],
    },
    proxy: {
      "/api": {
        target: "http://localhost:11368",
        changeOrigin: true,
      },
    },
  },
});
