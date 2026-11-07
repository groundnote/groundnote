import { bearerIdentity, type Right } from "../../src/db/ops-store.js";
import { SourceRequest } from "../../src/domain/source-schemas.js";
import { storeSource } from "../../src/domain/sources.js";
import { newServiceToken } from "../../src/ops/app.js";
import { NOW } from "../support/db.js";
import { jamieRequest, mailRequest } from "../domain/sources-fixtures.js";
import type { AppFixture } from "./fixture.js";

export const JAMIE_QUOTE = "bei den schwarzen Haken müssen wir immer erst die Lieferzeit abfragen";
export const MAIL_QUOTE = "Bei den schwarzen Haken bitte immer erst die Lieferzeit abfragen";

export function serviceBearer(f: AppFixture, scopes: string[] = ["acme"], rights: Right[] = ["read", "propose"]): { token: string; grant: string } {
  const token = newServiceToken();
  const grant = f.stores.ops.createGrant({ kind: "service", auth: "bearer", identity: bearerIdentity(token), scopes, rights, label: null });
  return { token, grant: grant.id };
}

/** Stores `jamie:m-42` and `mail:<abc@example.org>` in `scope` through the domain layer, as `feeder`. */
export function storeSources(f: AppFixture, scope = "acme", feeder = "service:0"): void {
  const db = f.stores.scopes.open(scope);
  for (const raw of [jamieRequest({ scope }), mailRequest({ scope })]) {
    const result = storeSource(db, SourceRequest.parse(raw), { feeder, now: NOW });
    if (!result.ok) throw new Error(result.conflict);
  }
}

export function proposalBody(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    scope: "acme",
    kind: "rule",
    statement: "Ask for the delivery time before ordering black hooks.",
    source: { kind: "jamie", id: "jamie:m-42", quote: JAMIE_QUOTE, timestamp_s: 120, link: "https://jamie.example/m-42?t=120" },
    said_at: "2026-03-12T09:02:00Z",
    speaker: "Bob",
    relations: [{ kind: "product", name: "Haken RAL 9005", ref: null }],
    keywords: ["haken", "lieferzeit"],
    valid_from: "2026-03-12",
    supersedes: null,
    ...overrides,
  };
}

export async function postProposal(f: AppFixture, token: string, payload: unknown): Promise<Response> {
  return f.app.request("/v1/proposals", {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify(payload),
  });
}
