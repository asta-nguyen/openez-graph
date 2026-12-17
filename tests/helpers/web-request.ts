import { createWebServer, getWebToken } from "../../apps/web/src/server/index";

export const WEB_ORIGIN = "http://127.0.0.1:11368";

/**
 * Sends a request the way the dashboard page does: addressed to the server's own loopback
 * host and port, from its own origin, with the page token. Headers in `init` override these.
 */
export function webRequest(
  app: ReturnType<typeof createWebServer>,
  path: string,
  init: RequestInit = {},
) {
  const headers = new Headers({ Origin: WEB_ORIGIN, "X-Openez-Token": getWebToken() });
  new Headers(init.headers).forEach((value, key) => headers.set(key, value));
  return app.request(`${WEB_ORIGIN}${path}`, { ...init, headers });
}
