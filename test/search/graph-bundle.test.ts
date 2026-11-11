import { afterEach, describe, expect, it } from "vitest";
import type { Db } from "../../src/db/connection.js";
import { linkId, reviewId } from "../../src/graph/ids.js";
import { SearchRequest, type Bundle } from "../../src/search/schemas.js";
import { annotateForeign } from "../../src/security/model-output.js";
import { closeStores, type Stores } from "../support/db.js";
import { seedEntity } from "../graph/support.js";
import { addRule, run, searchScopes, SETTINGS } from "./support.js";
import { ApprovalConfig } from "../../src/config/approval.js";
import { jsonLogger } from "../../src/log.js";
import { mergeEntities } from "../../src/structure/merge.js";
import type { StructureContext } from "../../src/structure/review.js";
import { ruleHead } from "../support/heads.js";

let ctx: { stores: Stores; acme: Db; beta: Db };

afterEach(() => {
  closeStores(ctx.stores);
});

interface LinkSpec {
  origin?: "proposed" | "human";
  confidence?: number;
  verdict?: "confirm" | "reject";
  validFrom?: string;
}

/** A stored link in `acme`, optionally with a person's review (docs/graph.md §3). */
function link(db: Db, from: string, to: string, type: string, spec: LinkSpec = {}): string {
  const origin = spec.origin ?? "proposed";
  const { seq } = db.prepare("SELECT coalesce(max(seq), 0) + 1 AS seq FROM link").get() as { seq: number };
  const id = linkId("acme", seq);
  const at = spec.validFrom ?? "2026-11-02T10:00:00Z";
  db.prepare(
    `INSERT INTO link (seq, id, from_ref, to_ref, type, origin, confidence, reason, evidence, valid_from, valid_to,
       created_at, created_by, follows_proposal) VALUES (?, ?, ?, ?, ?, ?, ?, 'named in the meeting', NULL, ?, NULL, ?, ?, 0)`,
  ).run(seq, id, from, to, type, origin, origin === "proposed" ? (spec.confidence ?? 0.9) : null, at, at, origin === "proposed" ? "agent:1" : "person:1");
  if (spec.verdict !== undefined) {
    const { n } = db.prepare("SELECT coalesce(max(seq), 0) + 1 AS n FROM review").get() as { n: number };
    db.prepare(
      `INSERT INTO review (seq, id, target, verdict, decided_by, decided_by_identity, decided_at, reason, new_version, via)
       VALUES (?, ?, ?, ?, 'person:1', 'reviewer@example.org', '2026-11-03T08:00:00Z', ?, NULL, 'single')`,
    ).run(n, reviewId("acme", n), `link/${id}`, spec.verdict, spec.verdict === "reject" ? "wrong object" : null);
  }
  return id;
}

/** Organisation › customer Y › object O, all confirmed. */
function hierarchy(db: Db): { org: string; customer: string; object: string } {
  const org = seedEntity(db, { name: "Haken AG", type: "organisation", status: "active" });
  const customer = seedEntity(db, { name: "Kunde Y", type: "customer", parent: org, status: "active" });
  const object = seedEntity(db, { name: "Halle 3", type: "object", parent: customer, status: "active" });
  return { org, customer, object };
}

function only(bundles: readonly Bundle[], ruleId: string): Bundle {
  const bundle = bundles.find((b) => b.head.ref.startsWith(`rule/${ruleId}@`));
  if (bundle === undefined) throw new Error(`no bundle for ${ruleId}`);
  return bundle;
}

const BODY = { scopes: ["acme"], text: "Haken" };

describe("bundles with graph links (G6)", () => {
  it("bundle with path: a confirmed concerns link gives head.entities with the root-first path and an entity group", async () => {
    ctx = searchScopes();
    const { acme, stores } = ctx;
    const { org, customer, object } = hierarchy(acme);
    const rule = addRule(acme, { status: "confirmed" });
    link(acme, `rule/${rule}`, `entity/${object}`, "concerns", { confidence: 0.7, verdict: "confirm" });

    const bundle = only((await run(stores, BODY)).bundles, rule);

    expect(ruleHead(bundle).entities).toEqual([
      {
        ref: `entity/${object}`,
        name: "Halle 3",
        type: "object",
        path: [
          { ref: `entity/${org}`, name: "Haken AG", type: "organisation" },
          { ref: `entity/${customer}`, name: "Kunde Y", type: "customer" },
          { ref: `entity/${object}`, name: "Halle 3", type: "object" },
        ],
        proposed: false,
      },
    ]);
    expect(bundle.groups.map((g) => g.kind)).toEqual(["source", "entity"]);
    expect(bundle.groups[1]).toEqual({
      kind: "entity",
      count: 1,
      more: 0,
      entries: [
        {
          ref: `entity/${object}`,
          kind: "entity",
          date: "2026-11-02T10:00:00Z",
          title: "Haken AG › Kunde Y › Halle 3",
          excerpt: null,
          link: null,
          origin: "proposed",
          proposed: false,
          adoption: null,
        },
      ],
    });
    expect(bundle.groups[0]?.entries[0]).toMatchObject({ origin: "deterministic", proposed: false });
    expect(bundle.line).toContain("— with 1 meeting, 1 entity;");
  });

  it("does not count a proposed low-confidence link; counts it marked proposed once it reaches the minimum", async () => {
    ctx = searchScopes();
    const { acme, stores } = ctx;
    const { object } = hierarchy(acme);
    const rule = addRule(acme, { status: "confirmed" });
    link(acme, `rule/${rule}`, `entity/${object}`, "concerns", { confidence: 0.6 });

    for (const minimum of [null, 0.8]) {
      const bundle = only((await run(stores, BODY, undefined, { ...SETTINGS, proposedMinConfidence: minimum })).bundles, rule);
      expect(ruleHead(bundle).entities).toEqual([]);
      expect(bundle.groups.map((g) => g.kind)).toEqual(["source"]);
      expect(bundle.line).not.toContain("entit");
    }

    const counted = only((await run(stores, BODY, undefined, { ...SETTINGS, proposedMinConfidence: 0.5 })).bundles, rule);
    expect(ruleHead(counted).entities.map((e) => [e.ref, e.proposed])).toEqual([[`entity/${object}`, true]]);
    expect(counted.groups.find((g) => g.kind === "entity")?.entries[0]).toMatchObject({ origin: "proposed", proposed: true });
    expect(counted.line).toContain("— with 1 meeting, 1 entity (of which 1 proposed);");
  });

  it("never counts a rejected link, whatever its confidence", async () => {
    ctx = searchScopes();
    const { acme, stores } = ctx;
    const { object } = hierarchy(acme);
    const rule = addRule(acme, { status: "confirmed" });
    link(acme, `rule/${rule}`, `entity/${object}`, "concerns", { confidence: 0.95, verdict: "reject" });

    const bundle = only((await run(stores, BODY, undefined, { ...SETTINGS, proposedMinConfidence: 0.5 })).bundles, rule);
    expect(ruleHead(bundle).entities).toEqual([]);
    expect(bundle.groups.map((g) => g.kind)).toEqual(["source"]);
  });

  it("lists contradicting rules in either direction and names them in the line", async () => {
    ctx = searchScopes();
    const { acme, stores } = ctx;
    const head = addRule(acme, { status: "confirmed", saidAt: "2026-03-10T09:00:00Z" });
    const other = addRule(acme, { status: "confirmed", statement: "Never ask the supplier before ordering hooks." });
    link(acme, `rule/${other}`, `rule/${head}`, "contradicts", { origin: "human" });

    const bundle = only((await run(stores, BODY)).bundles, head);
    const group = bundle.groups.find((g) => g.kind === "contradicts");
    expect(group?.entries.map((e) => [e.ref, e.origin, e.proposed])).toEqual([[`rule/${other}@2`, "human", false]]);
    expect(bundle.line).toContain("1 contradicting rule;");
    expect(only((await run(stores, BODY)).bundles, other).groups.map((g) => g.kind)).toContain("contradicts");
  });

  it("puts rules linked to an ancestor of the head's entity into same-relation", async () => {
    ctx = searchScopes();
    const { acme, stores } = ctx;
    const { customer, object } = hierarchy(acme);
    const head = addRule(acme, { status: "confirmed" });
    const atCustomer = addRule(acme, { status: "confirmed", statement: "Customer Y wants hooks in RAL 9005." });
    addRule(acme, { status: "confirmed", statement: "Unrelated hooks rule." });
    link(acme, `rule/${head}`, `entity/${object}`, "concerns", { verdict: "confirm" });
    link(acme, `rule/${atCustomer}`, `entity/${customer}`, "concerns", { origin: "human" });

    const bundle = only((await run(stores, BODY)).bundles, head);
    const group = bundle.groups.find((g) => g.kind === "same-relation");
    expect(group?.entries.map((e) => [e.ref, e.origin])).toEqual([[`rule/${atCustomer}@2`, "human"]]);
    expect(bundle.groups.map((g) => g.kind)).toEqual(["source", "entity", "same-relation"]);
  });

  it("entity filter finds a rule at customer Y for an object below Y; one scope only", async () => {
    ctx = searchScopes();
    const { acme, stores } = ctx;
    const { customer, object } = hierarchy(acme);
    const atCustomer = addRule(acme, { status: "confirmed" });
    addRule(acme, { status: "confirmed" });
    link(acme, `rule/${atCustomer}`, `entity/${customer}`, "belongs_to", { origin: "human" });

    const res = await run(stores, { ...BODY, entity: object });
    expect(res.bundles.map((b) => b.head.ref)).toEqual([`rule/${atCustomer}@2`]);
    expect(SearchRequest.safeParse({ scopes: ["acme", "beta"], text: "Haken", entity: object }).success).toBe(false);
    expect(SearchRequest.safeParse({ scopes: ["beta"], text: "Haken", entity: object }).success).toBe(false);
  });

  it("entity filter finds an entry naming the entity in details, also after that entity was merged (docs/memory.md §4)", async () => {
    ctx = searchScopes();
    const { acme, stores } = ctx;
    const keep = seedEntity(acme, { name: "Haken AG", type: "partner", status: "active" });
    const twin = seedEntity(acme, { name: "Haken AG", type: "partner", status: "active" });
    const own = addRule(acme, { status: "confirmed", kind: "fact", details: { subject: `entity/${keep}`, key: null, value: null } });
    const onTwin = addRule(acme, { status: "confirmed", kind: "fact", details: { subject: `entity/${twin}`, key: null, value: null } });
    addRule(acme, { status: "confirmed" });
    const found = async (entity: string) => (await run(stores, { ...BODY, entity })).bundles.map((b) => b.head.ref).sort();
    expect(await found(keep)).toEqual([`rule/${own}@2`]);

    const context: StructureContext = { scope: "acme", grantId: "person:7", identity: "reviewer@example.org", now: new Date("2026-11-08T12:00:00Z"), zone: "Europe/Berlin", maxDepth: 16, approval: ApprovalConfig.parse({ mode: "autonomous" }), sealedScope: false, log: jsonLogger(() => undefined) };
    expect(mergeEntities(acme, { from: twin, into: keep, reason: "one partner" }, context).ok).toBe(true);
    expect(await found(keep)).toEqual([`rule/${own}@2`, `rule/${onTwin}@2`]);
    expect(await found(twin)).toEqual([`rule/${own}@2`, `rule/${onTwin}@2`]);
  });

  it("classifies the new server fields (entity refs, origin, proposed) as server text for the model", () => {
    const entry = { ref: "entity/acme-e0001", kind: "entity", date: "2026-11-02T10:00:00Z", origin: "proposed", proposed: true };
    expect(annotateForeign(entry)).not.toHaveProperty("untrusted");
    expect(annotateForeign({ ...entry, title: "Haken AG › Kunde Y" })).toHaveProperty("untrusted", true);
  });
});
