import { createWebServer, getWebToken } from "../../apps/web/src/server/index";

export const WEB_PORT = 11368;
export const WEB_ORIGIN = webOrigin(WEB_PORT);

/** The dashboard page's own origin for a server listening on `port`. */
export function webOrigin(port: number = WEB_PORT): string {
  return `http://127.0.0.1:${port}`;
}

/**
 * Sends a request the way the dashboard page does: addressed to the server's own loopback
 * host and port, from its own origin, with the page token. Headers in `init` override these.
 * Pass `port` when the server was created with a port other than 11368.
 */
export function webRequest(
  app: ReturnType<typeof createWebServer>,
  path: string,
  init: RequestInit = {},
  port: number = WEB_PORT,
) {
  const origin = webOrigin(port);
  const headers = new Headers({ Origin: origin, "X-Openez-Token": getWebToken() });
  new Headers(init.headers).forEach((value, key) => headers.set(key, value));
  return app.request(`${origin}${path}`, { ...init, headers });
}
