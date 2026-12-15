// The memory of `approval standing-discard sample`, page by page (A-9955, D496), and of the standing dry run the
// approval page computes before an attestation (`--dry-run`, P-13386). See README.md.
import { parseArgs } from "node:util";
import { ApprovalConfig } from "../../src/config/approval.js";
import { parseConfig } from "../../src/config/file.js";
import { EXTRACTION_GRANT } from "../../src/contracts/extraction.js";
import type { Db } from "../../src/db/connection.js";
import { rerunApprovalOnCopy } from "../../src/decision/policy/approval-rerun.js";
import { intake } from "../../src/decision/policy/intake.js";
import { absorbCorroborating } from "../../src/domain/kinds/proposal-port.js";
import { ProposalRequest } from "../../src/domain/proposal-schemas.js";
import { searchSettings } from "../../src/domain/rules.js";
import { SourceRequest } from "../../src/domain/source-schemas.js";
import { storeSource } from "../../src/domain/sources.js";
import { jsonLogger } from "../../src/log.js";
import { standingDryRun, standingSamplePage } from "../../src/main.js";
import { mailRequest } from "../../test/domain/sources-fixtures.js";
import { validConfig } from "../../test/support/config.js";
import { closeStores, NOW, openStores, tempDir } from "../../test/support/db.js";

const { values } = parseArgs({ args: process.argv.slice(2).filter((a) => a !== "--"), options: { sources: { type: "string", default: "45" }, "per-source": { type: "string", default: "60" }, "no-yield": { type: "boolean", default: false }, "dry-run": { type: "boolean", default: false }, "no-gc": { type: "boolean", default: false } } });
const SOURCES = Number(values.sources);
const PER = Number(values["per-source"]);
const SETTINGS = searchSettings(parseConfig(validConfig()));
const AUTONOMOUS = ApprovalConfig.parse({ mode: "autonomous", internal_senders: ["example.org"], authserv_ids: ["mx.example.org"] });
const TRUSTED = "mx.example.org; spf=pass smtp.mailfrom=example.org; dkim=pass header.d=example.org; dmarc=pass header.from=example.org";
const log = jsonLogger(() => undefined, () => NOW);
const gc = (globalThis as { gc?: () => void }).gc;
if (gc === undefined) throw new Error("run with node --expose-gc");

/** An invented word per number, so the statements bring many distinct terms into the lexical index. */
function word(n: number): string {
  let out = "";
  for (let x = n + 7; x > 0; x = Math.floor(x / 23)) out += "bcdfghklmnprstvwzaeiou"[x % 22] ?? "";
  return out;
}

/** One mail source and the extraction's first proposal on it, filed by intake: the template its copies take after. */
function template(db: Db, k: number): string {
  const line = `Die Bauteile der Reihe ${word(k)} kommen aus dem Lager Nord.`;
  const mail = mailRequest({ scope: "acme", text: line, attachments: [] });
  const id = `mail:<quelle-${String(k)}@example.org>`;
  const auth = { from: "einkauf@example.org", authentication_results: [TRUSTED] };
  const stored = storeSource(db, SourceRequest.parse({ ...mail, source: { ...(mail.source as object), id, auth } }), { feeder: "service:1", now: NOW });
  if (!stored.ok) throw new Error(stored.conflict);
  const result = intake(
    db,
    ProposalRequest.parse({ scope: "acme", kind: "rule", statement: line, source: { kind: "mail", id, quote: line, link: null }, said_at: "2026-03-12T09:00:00Z", speaker: null, relations: [], keywords: [], valid_from: "2026-03-12", supersedes: null }),
    { channel: "mcp", grantId: EXTRACTION_GRANT, rights: ["read", "propose"], now: NOW, publicUrl: "https://groundnote.example.org", search: SETTINGS, approval: undefined, feeders: [], release: undefined, agentEmails: new Set<string>(), log },
  );
  if (!result.ok) throw new Error(`refused: ${result.refusal}`);
  const rule = /^[a-z]+\/(.+)@\d+$/.exec(result.created.ref)?.[1];
  if (rule === undefined) throw new Error(result.created.ref);
  return rule;
}

/** `SOURCES` sources with `PER` first versions of the extraction each, copied by SQL: from the 31st on each goes as `volume`. */
function stock(db: Db): void {
  const templates = Array.from({ length: SOURCES }, (_, k) => template(db, k));
  const rule = db.prepare("INSERT INTO rule (seq, id, created_at, created_by) SELECT ?, ?, created_at, created_by FROM rule WHERE id = ?");
  const version = db.prepare(
    "INSERT INTO rule_version (rule_id, version, kind, statement, source_id, quote, timestamp_s, source_link, said_at, speaker, relations, keywords, valid_from, valid_until, expires_on, supersedes, superseded_by, status, reason, changed_by, changed_at, details, reading) SELECT ?, 1, kind, ?, source_id, quote, timestamp_s, source_link, said_at, speaker, relations, keywords, valid_from, valid_until, expires_on, supersedes, superseded_by, status, reason, changed_by, changed_at, details, reading FROM rule_version WHERE rule_id = ? AND version = 1",
  );
  db.transaction(() => {
    let seq = db.prepare("SELECT max(seq) FROM rule").pluck().get() as number;
    for (let i = 1; i < PER; i += 1) {
      for (const [k, t] of templates.entries()) {
        seq += 1;
        const id = `acme-${String(seq).padStart(5, "0")}`;
        rule.run(seq, id, t);
        version.run(id, `Die Bauteile ${word(seq * 31)} und ${word(seq * 17 + k)} der Reihe ${word(k)} kommen am ${String(1 + (i % 28))}. aus dem Lager ${word(i)}.`, t);
      }
    }
  })();
}

const stores = openStores(tempDir());
stores.scopes.create("acme");
const db = stores.scopes.open("acme");
stock(db);
const follow = () => ({ now: NOW, search: SETTINGS, approval: AUTONOMOUS, feeders: [], release: undefined, log, absorb: absorbCorroborating, agentEmails: new Set<string>() });
const mb = (n: number): number => Math.round(n / 1048576);
function measure(page: number, examined: number): void {
  // Without the forced collection the RSS shows what a host sees, where V8 collects on its own schedule (P-13386).
  if (!values["no-gc"]) gc?.();
  const m = process.memoryUsage();
  const line = { page, examined, heapUsed: mb(m.heapUsed), heapTotal: mb(m.heapTotal), external: mb(m.external), rss: mb(m.rss), maxRss: Math.round(process.resourceUsage().maxRSS / 1024) };
  process.stdout.write(`${JSON.stringify(line)}\n`);
}

/** The dry run of the approval page in one call (P-13386, D499): measured before each page of the copy and after the last. */
async function dryRun(): Promise<void> {
  let pages = 0;
  let examined = 0;
  const counted: typeof rerunApprovalOnCopy = (copy, s, context, after) => {
    if (pages > 0) measure(pages, examined);
    pages += 1;
    return rerunApprovalOnCopy(copy, s, context, after);
  };
  const count = await standingDryRun(follow, stores.scopes.dataDir, { page: counted })(() => db, stores.scopes.path("acme"), "acme", { signal: new AbortController().signal, onPage: (n) => {
    examined = n;
  } });
  measure(pages, examined);
  process.stdout.write(`${JSON.stringify({ open: open(), pages, ...count })}\n`);
}

/** The sample, one call per page as the CLI asks it (A-9955). */
async function sample(): Promise<void> {
  let pages = 0;
  let examined = 0;
  for (let after: number | null = 0; after !== null; ) {
    const answer = standingSamplePage(db, "acme", follow, { hit: "volume-any", limit: 30, seed: 1, after });
    pages += 1;
    examined += answer.examined;
    after = answer.next_after;
    // Between two ops calls the event loop turns once; only then the native memory of a page is given back (D496).
    if (!values["no-yield"]) await new Promise((resolve) => setTimeout(resolve, 50));
    measure(pages, examined);
  }
  process.stdout.write(`${JSON.stringify({ open: open(), pages, yield: !values["no-yield"] })}\n`);
}

const open = (): number => db.prepare("SELECT count(*) FROM current_version WHERE status = 'proposed'").pluck().get() as number;
measure(0, 0);
await (values["dry-run"] ? dryRun() : sample());
closeStores(stores);
