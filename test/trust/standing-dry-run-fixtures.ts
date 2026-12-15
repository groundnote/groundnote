import { ApprovalConfig } from "../../src/config/approval.js";
import { parseConfig } from "../../src/config/file.js";
import { EXTRACTION_GRANT } from "../../src/contracts/extraction.js";
import type { Db } from "../../src/db/connection.js";
import { intake } from "../../src/decision/policy/intake.js";
import type { TrustRerunContext } from "../../src/decision/policy/trust-refresh.js";
import { absorbCorroborating } from "../../src/domain/kinds/proposal-port.js";
import { ProposalRequest } from "../../src/domain/proposal-schemas.js";
import { searchSettings } from "../../src/domain/rules.js";
import { SourceRequest } from "../../src/domain/source-schemas.js";
import { storeSource } from "../../src/domain/sources.js";
import { jsonLogger } from "../../src/log.js";
import { mailRequest } from "../domain/sources-fixtures.js";
import { validConfig } from "../support/config.js";
import { NOW, openStores, tempDir, type Stores } from "../support/db.js";

// An invented stock of open proposals in scope `acme` for the standing dry run, filed as `eval/standing-sample/run.ts`
// files it: per source one proposal by intake, its further versions copied by SQL, from the 31st on each held by `volume`.

const SETTINGS = searchSettings(parseConfig(validConfig()));
const AUTONOMOUS = ApprovalConfig.parse({ mode: "autonomous", internal_senders: ["example.org"], authserv_ids: ["mx.example.org"] });
const TRUSTED = "mx.example.org; spf=pass smtp.mailfrom=example.org; dkim=pass header.d=example.org; dmarc=pass header.from=example.org";
const log = jsonLogger(() => undefined, () => NOW);

/** The rerun's settings for the stock: autonomous, so its pages classify, adopt and hold as in production. */
export const stockFollow = (): TrustRerunContext => ({ now: NOW, search: SETTINGS, approval: AUTONOMOUS, feeders: [], release: undefined, log, absorb: absorbCorroborating, agentEmails: new Set<string>() });

/** An invented word per number, so the statements bring many distinct terms into the lexical index. */
function word(n: number): string {
  let out = "";
  for (let x = n + 7; x > 0; x = Math.floor(x / 23)) out += "bcdfghklmnprstvwzaeiou"[x % 22] ?? "";
  return out;
}

/** One mail source and the extraction's first proposal on it, filed by intake: the template its copies take after. */
function template(db: Db, k: number): string {
  const line = templateStatement(k);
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

/** A further open first version of `template`'s source saying `statement`, by SQL: it takes the next `rule.seq`; `about` sets its relations and keywords. */
export type AddVersion = (template: string, statement: string, about?: { relations: { kind: string; name: string; ref: null }[]; keywords: string[] }) => string;

/** Fresh stores with `sources` mail sources in scope `acme`, each with its first proposal filed by intake. */
export function openSources(sources: number): { stores: Stores; db: Db; templates: string[]; add: AddVersion } {
  const stores = openStores(tempDir());
  stores.scopes.create("acme");
  const db = stores.scopes.open("acme");
  const templates = Array.from({ length: sources }, (_, k) => template(db, k));
  const rule = db.prepare("INSERT INTO rule (seq, id, created_at, created_by) SELECT ?, ?, created_at, created_by FROM rule WHERE id = ?");
  const version = db.prepare(
    "INSERT INTO rule_version (rule_id, version, kind, statement, source_id, quote, timestamp_s, source_link, said_at, speaker, relations, keywords, valid_from, valid_until, expires_on, supersedes, superseded_by, status, reason, changed_by, changed_at, details, reading) SELECT ?, 1, kind, ?, source_id, quote, timestamp_s, source_link, said_at, speaker, coalesce(?, relations), coalesce(?, keywords), valid_from, valid_until, expires_on, supersedes, superseded_by, status, reason, changed_by, changed_at, details, reading FROM rule_version WHERE rule_id = ? AND version = 1",
  );
  const add: AddVersion = (t, statement, about) => {
    const seq = (db.prepare("SELECT max(seq) FROM rule").pluck().get() as number) + 1;
    const id = `acme-${String(seq).padStart(5, "0")}`;
    rule.run(seq, id, t);
    version.run(id, statement, about === undefined ? null : JSON.stringify(about.relations), about === undefined ? null : JSON.stringify(about.keywords), t);
    return id;
  };
  return { stores, db, templates, add };
}

/** An invented statement of the stock, distinct for each `seq`. */
export const stockStatement = (seq: number, k: number, i: number): string =>
  `Die Bauteile ${word(seq * 31)} und ${word(seq * 17 + k)} der Reihe ${word(k)} kommen am ${String(1 + (i % 28))}. aus dem Lager ${word(i)}.`;

/** The statement of the first proposal of source `k`, filed by intake. */
export const templateStatement = (k: number): string => `Die Bauteile der Reihe ${word(k)} kommen aus dem Lager Nord.`;

/** `sources` mail sources with `perSource` open first versions each in scope `acme` of fresh stores. */
export function openStock(sources: number, perSource: number): { stores: Stores; db: Db } {
  const { stores, db, templates, add } = openSources(sources);
  db.transaction(() => {
    for (let i = 1; i < perSource; i += 1) {
      for (const [k, t] of templates.entries()) {
        const seq = (db.prepare("SELECT max(seq) FROM rule").pluck().get() as number) + 1;
        add(t, stockStatement(seq, k, i));
      }
    }
  })();
  return { stores, db };
}
