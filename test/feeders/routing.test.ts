import { describe, expect, it } from "vitest";
import { routeMailbox, routeMeeting } from "../../src/feeders/routing.js";

const ROUTES = [{ tag: "Einkauf", scope: "acme" }, { tag: "Lager", scope: "acme" }, { tag: "Vertrieb", scope: "beta" }];

describe("routing", () => {
  it("sends tags of one scope there, the default never interfering", () => {
    expect(routeMeeting({ routes: ROUTES, default_scope: "beta" }, ["Einkauf", "Lager"])).toEqual({ kind: "scope", scope: "acme" });
  });

  it("matches exactly after NFC", () => {
    const routes = [{ tag: "März", scope: "acme" }];
    expect(routeMeeting({ routes }, ["März"])).toEqual({ kind: "scope", scope: "acme" });
    expect(routeMeeting({ routes }, ["märz"])).toEqual({ kind: "unrouted", reason: "no-route", candidates: [] });
  });

  it("stays unrouted on two scopes, also with a default", () => {
    expect(routeMeeting({ routes: ROUTES, default_scope: "acme" }, ["Einkauf", "Vertrieb"])).toEqual({ kind: "unrouted", reason: "ambiguous-tags", candidates: ["acme", "beta"] });
  });

  it("takes the default without a match, and is unrouted without one", () => {
    expect(routeMeeting({ routes: ROUTES, default_scope: "beta" }, ["Sonst"])).toEqual({ kind: "scope", scope: "beta" });
    expect(routeMeeting({ routes: ROUTES }, [])).toEqual({ kind: "unrouted", reason: "no-route", candidates: [] });
  });

  it("gives a mailbox its scope", () => {
    const feeder = { mailboxes: [{ address: "post@example.org", scope: "acme" }] };
    expect(routeMailbox(feeder, "post@example.org")).toEqual({ kind: "scope", scope: "acme" });
    expect(routeMailbox(feeder, "other@example.org").kind).toBe("unrouted");
  });
});
