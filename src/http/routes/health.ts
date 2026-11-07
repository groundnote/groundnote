import type { App, RouteDeps } from "../app.js";

export function registerHealth(app: App, deps: RouteDeps): void {
  app.get("/health", (c) =>
    c.json({ ok: true, service: "groundnote", instance: deps.config.instance, version: deps.version }),
  );
}
