import { expect } from "vitest";
import { ApprovalConfig } from "../../../src/config/approval.js";
import { parseConfig } from "../../../src/config/file.js";
import type { Db } from "../../../src/db/connection.js";
import { decide } from "../../../src/decision/decide.js";
import { intake } from "../../../src/decision/policy/intake.js";
import { drawSample } from "../../../src/decision/policy/sample.js";
import { ProposalRequest } from "../../../src/domain/proposal-schemas.js";
import { searchSettings } from "../../../src/domain/rules.js";
import { SourceRequest } from "../../../src/domain/source-schemas.js";
import { storeSource } from "../../../src/domain/sources.js";
import { jsonLogger } from "../../../src/log.js";
import { brakeOf } from "../../../src/trust/sample.js";
import { mailRequest } from "../../domain/sources-fixtures.js";
import { NOW } from "../../support/db.js";
import { validConfig } from "../../support/config.js";

// An engaged sample brake in any scope file (D458): five adoptions by mode in week 45, drawn on Monday 2026-11-09, two
// of them judged wrong by a person. Mail and statements are invented.

const SETTINGS = searchSettings(parseConfig(validConfig()));
const MAIL = "mail:<regal@example.org>";
const TRUSTED = "mx.example.org; dmarc=pass header.from=example.org";
const LINES = [
  "Besucher melden sich am Empfang im Erdgeschoss an.",
  "Paletten aus Holz stapeln wir höchstens vier hoch.",
  "Gabelstapler parken nachts in der Ladezone Süd.",
  "Kundenmuster lagern im Glasschrank neben der Küche.",
  "Schutzhelme hängen links vom Rolltor.",
];
export const BRAKE_MONDAY = new Date("2026-11-09T08:00:00Z");
/** After the verdicts that engaged the brake. */
export const BRAKE_LATER = new Date("2026-11-11T09:00:00Z");

export function engageBrake(db: Db): void {
  const internal = mailRequest({ text: LINES.join("\n"), attachments: [] });
  const stored = storeSource(db, SourceRequest.parse({ ...internal, source: { ...(internal.source as object), id: MAIL, auth: { from: "lager@example.org", authentication_results: [TRUSTED] } } }), { feeder: "service:1", now: NOW });
  if (!stored.ok) throw new Error(stored.conflict);
  const approval = ApprovalConfig.parse({ mode: "autonomous", internal_senders: ["example.org"], authserv_ids: ["mx.example.org"], max_auto_per_day: 100 });
  const ids = LINES.map((line) => {
    const request = ProposalRequest.parse({
      scope: "acme", kind: "rule", statement: line, source: { kind: "mail", id: MAIL, quote: line, link: null }, said_at: "2026-11-04T09:00:00Z",
      speaker: null, relations: [], keywords: [], valid_from: "2026-11-04", supersedes: null,
    }) as ProposalRequest;
    const result = intake(db, request, {
      channel: "mcp", grantId: "service:1", rights: ["read", "propose"], now: NOW, publicUrl: "https://groundnote.example.org", search: SETTINGS, approval,
      feeders: [], release: undefined, agentEmails: new Set<string>(), log: jsonLogger(() => undefined, () => NOW),
    });
    if (!result.ok || result.created.adoption !== "auto") throw new Error("not adopted");
    return result.created.ref.replace(/^rule\/(.+)@\d+$/, "$1");
  });
  expect(drawSample(db, { size: 10, zone: "Europe/Berlin", now: BRAKE_MONDAY })).toMatchObject({ drawn: 5 });
  const person = { grantId: "person:1", identity: "anna@example.org", now: BRAKE_LATER, lexical: SETTINGS.lexical, structure: { approval: undefined, scope: "acme", zone: "Europe/Berlin", log: jsonLogger(() => undefined) } };
  ids.forEach((id, i) => {
    const version = db.prepare("SELECT version FROM current_version WHERE rule_id = ?").pluck().get(id) as number;
    const request = i < 2 ? ({ decision: "revoke", version, reason: "Stimmt nicht.", valid_until: "2026-11-11" } as const) : ({ decision: "review", version } as const);
    if (!decide(db, id, request, person).ok) throw new Error("decision refused");
  });
  expect(brakeOf(db, BRAKE_LATER, new Set()).engaged).toBe(true);
}
