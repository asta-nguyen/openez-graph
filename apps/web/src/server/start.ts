import { serve } from "@hono/node-server";
import { fileURLToPath } from "node:url";
import { writeDevTokenFile } from "./dev-token";
import { createWebServer, getWebToken } from "./index";

// Dev-only entry (`pnpm dev:api`), run next to the Vite dev server on port 5173. Vite serves
// index.html in this mode, so hand it this process's API token through a file that only the
// current user can read (see apps/web/vite.config.ts).
const port = Number(process.env.API_PORT ?? 11368);
const app = createWebServer({ port, dev: true });

const tokenFile = fileURLToPath(new URL("../../node_modules/.openez-dev-token", import.meta.url));

serve({ fetch: app.fetch, hostname: "127.0.0.1", port }, (info) => {
  // Written only once the port is bound: if another instance already holds it, this process
  // fails to listen and leaves that instance's token in place.
  writeDevTokenFile(tokenFile, getWebToken());
  console.log(`OpenEZ Graph API server: http://${info.address}:${info.port}`);
});
