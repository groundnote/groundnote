import type { App, RouteDeps } from "../app.js";

/** RFC 9728 protected resource metadata; dev-token mode names no authorization server. */
export function registerWellKnown(app: App, deps: RouteDeps): void {
  const resource = `${deps.config.public_url}/mcp`;
  const body =
    deps.auth.mode === "cloudflare-access"
      ? { resource, authorization_servers: [deps.auth.teamDomain], bearer_methods_supported: ["header"] }
      : { resource, bearer_methods_supported: ["header"] };
  app.get("/.well-known/oauth-protected-resource", (c) => c.json(body));
}
