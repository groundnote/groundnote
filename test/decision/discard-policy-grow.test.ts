import { afterEach, describe, expect, it } from "vitest";
import { ApprovalConfig } from "../../src/config/approval.js";
import { parseConfig } from "../../src/config/file.js";
import type { Db } from "../../src/db/connection.js";
import { applyDiscardPolicies } from "../../src/decision/discard-apply.js";
import { attestDiscardPolicy, draftDiscardPolicy, previewDiscardPolicy } from "../../src/decision/discard-attest.js";
import { intake } from "../../src/decision/policy/intake.js";
import { ProposalRequest } from "../../src/domain/proposal-schemas.js";
import { searchSettings } from "../../src/domain/rules.js";
import { SourceRequest } from "../../src/domain/source-schemas.js";
import { storeSource } from "../../src/domain/sources.js";
import { jsonLogger } from "../../src/log.js";
import { DEFAULT_OPTIONS } from "../../src/search/lexical/options.js";
import { DiscardFilter } from "../../src/trust/discard-schemas.js";
import { mailRequest } from "../domain/sources-fixtures.js";
import { closeStores, NOW, openStores, tempDir, type Stores } from "../support/db.js";
import { validConfig } from "../support/config.js";

// The finding S1 of #432 (verifier test, kept): a source that crosses the volume threshold only after the attestation
// must not pull its older proposals, nor its new ones, into the policy. The policy rejects only the set the person saw.
// Mail and lines are invented.

const SETTINGS = searchSettings(parseConfig(validConfig()));
const TRUSTED = "mx.example.org; dmarc=pass header.from=example.org";
const MANUAL = ApprovalConfig.parse({ mode: "manual", internal_senders: ["example.org"], authserv_ids: ["mx.example.org"] });
const A = "mail:<lager@example.org>";
const B = "mail:<buero@example.org>";
const LINES_A = Array.from({ length: 32 }, (_, i) => `Lagerposten Nummer ${String(i)} steht im Regal Alpha${String(i)}.`);
const LINES_B = Array.from({ length: 32 }, (_, i) => `Bürovorgang Zeichen ${String(i)} liegt im Ordner Beta${String(i)}.`);

const opened: Stores[] = [];
afterEach(() => {
  for (const s of opened.splice(0)) closeStores(s);
});

function store(db: Db, id: string, lines: string[]): void {
  const mail = mailRequest({ scope: "acme", text: lines.join("\n"), attachments: [] });
  const auth = { from: "lager@example.org", authentication_results: [TRUSTED] };
  const stored = storeSource(db, SourceRequest.parse({ ...mail, source: { ...(mail.source as object), id, auth } }), { feeder: "service:1", now: NOW });
  if (!stored.ok) throw new Error(stored.conflict);
}

function file(db: Db, source: string, line: string, grant: string): string {
  const request = ProposalRequest.parse({
    scope: "acme",
    kind: "rule",
    statement: line,
    source: { kind: "mail", id: source, quote: line, link: null },
    said_at: "2026-03-12T09:00:00Z",
    speaker: null,
    relations: [],
    keywords: [],
    valid_from: "2026-03-12",
    supersedes: null,
  });
  const result = intake(db, request, {
    channel: "mcp",
    grantId: grant,
    rights: ["read", "propose"],
    now: NOW,
    publicUrl: "https://groundnote.example.org",
    search: SETTINGS,
    approval: MANUAL,
    feeders: [],
    release: undefined,
    agentEmails: new Set<string>(),
    log: jsonLogger(() => undefined, () => NOW),
  });
  if (!result.ok) throw new Error(`refused: ${result.refusal}`);
  return /^rule\/(.+)@1$/.exec(result.created.ref)?.[1] ?? "";
}

describe("discard policy and a source that grows after the attestation (#432 S1)", () => {
  it("rejects only the attested set: never older proposals of a source that crossed volume later, never its new ones", () => {
    const stores = openStores(tempDir());
    opened.push(stores);
    stores.scopes.create("acme");
    const db = stores.scopes.open("acme");
    store(db, A, LINES_A);
    store(db, B, LINES_B);
    const ofA = LINES_A.slice(0, 31).map((l) => file(db, A, l, "service:1"));
    const oldB = LINES_B.slice(0, 12).map((l) => file(db, B, l, "service:1"));
    const read = { now: NOW, search: SETTINGS, approval: MANUAL, feeders: [], log: jsonLogger(() => undefined, () => NOW) };
    const drafted = draftDiscardPolicy(db, "acme", DiscardFilter.parse({ exception: "volume", source_kind: "mail" }), NOW);
    if (!drafted.ok) throw new Error(drafted.error.code);
    const policy = drafted.policy;
    const preview = previewDiscardPolicy(db, "acme", policy.id, read);
    if (!preview.ok) throw new Error(preview.error.code);
    const seen = preview.preview.dry_run_count;
    const person = { grantId: "person:1", identity: "anna@example.org", agentEmails: new Set<string>(), via: "cli" as const };
    const request = { id: policy.id, policySha256: policy.policy_sha256, dryRunCount: seen, matchSha256: preview.preview.match_sha256 };
    const attested = attestDiscardPolicy(db, "acme", person, request, read);
    if (!attested.ok) throw new Error(attested.error.code);
    // After the attestation an agent files 19 more proposals on B with real quotes: B now holds 31 and raises volume.
    const newB = LINES_B.slice(12, 31).map((l) => file(db, B, l, "service:2"));
    const context = { ...read, lexical: DEFAULT_OPTIONS, structure: { approval: MANUAL, scope: "acme", zone: "Europe/Berlin", log: read.log }, attesterActive: () => true };
    const answer = applyDiscardPolicies(db, "acme", context, { after: 0, dryRun: false, startedBy: "tick" });
    const rejected = answer.policies[0]?.rejected ?? [];
    const hit = (ids: string[]) => ids.filter((id) => rejected.includes(`rule/${id}@2`));
    expect(seen).toBeGreaterThan(0);
    expect(rejected).toHaveLength(seen);
    expect(hit(ofA)).toHaveLength(seen);
    expect(hit(oldB)).toEqual([]);
    expect(hit(newB)).toEqual([]);
  });
});
