import { createHash } from "node:crypto";
import type { Config } from "../config/file.js";
import { DETAILS, type EntityRef, type EntryKind } from "../contracts/kinds.js";
import type { EntryLine, KnowledgePage, SourceKind, KnowledgeSection, OpenItems, OpenQuery, Timeline, TimelineQuery } from "../contracts/output.js";
import type { EntryFilter, EntryReadPort, IdentityPort, KnowledgeCache, KnowledgeReadPort, KnowledgeView, RenderableEntry } from "../contracts/ports.js";
import type { Db } from "../db/connection.js";
import { REDACTED_TEXT } from "../db/redaction-columns.js";
import { markOf, tombstoneOf } from "../domain/redacted.js";
import { dayInZone, todayIn } from "../domain/time.js";
import { entityRef, parseEntityRef, scopeOfEntityId } from "../graph/ids.js";
import { aliasesOf, loadEntity, pathOf } from "../graph/read.js";
import { notConnected } from "./connected.js";
import { listCoverage } from "./coverage.js";
import { liveFor, type LinkConnectors } from "./live.js";
import { checkSummary, type SummaryWriter } from "./summary.js";

/** Entries read per section before the section limit cuts; `total` counts up to here. */
export const SECTION_SCAN = 1000;
/** Timeline items when the query names no `limit`. */
export const TIMELINE_DEFAULT_LIMIT = 100;
/** Items per list of open items when the query names no `limit`. */
export const OPEN_DEFAULT_LIMIT = 50;

export interface KnowledgeDeps {
  entries: EntryReadPort;
  identity: IdentityPort;
  links: LinkConnectors;
  scopes: { open(scope: string): Db };
  config: Pick<Config, "feeders" | "connectors" | "scopes" | "memory" | "zone">;
  now: () => Date;
  /** Absent: no summary, whatever the config says. */
  summary?: SummaryWriter;
  /** Errors of the background summary; class only, never text. */
  onSummaryError?: (error: unknown) => void;
}

interface Paged<T> { items: T[]; total: number; truncated: boolean }

function paged<T>(all: readonly T[], limit: number, scanned: boolean): Paged<T> {
  return { items: all.slice(0, limit), total: all.length, truncated: all.length > limit || scanned };
}

const newestFirst = (a: RenderableEntry, b: RenderableEntry): number => b.line.said_at.localeCompare(a.line.said_at) || a.line.ref.localeCompare(b.line.ref);

function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

const unversioned = (ref: string): string => ref.replace(/@\d+$/, "");

/** The entity and every descendant, by the closure table. */
function subtree(db: Db, id: string): Set<string> {
  const ids = db.prepare("SELECT descendant_id FROM entity_closure WHERE ancestor_id = ?").pluck().all(id) as string[];
  return new Set([id, ...ids].map((each) => entityRef(each)));
}

function commitmentOf(entry: RenderableEntry): ReturnType<typeof DETAILS.commitment.parse> | null {
  const parsed = DETAILS.commitment.safeParse(entry.details);
  return parsed.success ? parsed.data : null;
}

function questionOf(entry: RenderableEntry): ReturnType<typeof DETAILS.question.parse> | null {
  const parsed = DETAILS.question.safeParse(entry.details);
  return parsed.success ? parsed.data : null;
}

/** The entities that hold a role in an open commitment or question. */
function roleRefs(entry: RenderableEntry): EntityRef[] {
  const c = commitmentOf(entry);
  const q = c === null ? questionOf(entry) : null;
  const roles = c !== null ? [c.debtor, c.creditor] : q !== null ? [q.asked_by, q.asked_of] : [];
  return roles.filter((role): role is EntityRef => role !== null);
}

/**
 * Knowledge page, timeline and open items (docs/memory.md §5, §9), built on read from the ports of
 * packages 1 and 2 and from the graph of the scope file. Nothing here is a truth: every line is an
 * `EntryLine` of an existing entry, and a redacted entry is not in the lists the port gives. Page and timeline show
 * the view their caller names (`KnowledgeView`, architecture.md §17.2, §17.10 V1b): `default` leaves out a proposal held
 * for a person, while the waiting proposals of `open_items` list every one, held ones too, each marked by its `trust`.
 */
export class KnowledgeService implements KnowledgeReadPort {
  constructor(private readonly deps: KnowledgeDeps) {}

  private list(filter: Omit<EntryFilter, "limit"> & { limit?: number }): Promise<readonly RenderableEntry[]> {
    return this.deps.entries.list({ ...filter, limit: filter.limit ?? SECTION_SCAN });
  }

  /** A redacted entity gives no live hint: its identifiers would name it. */
  private envelope(scope: string, entities: readonly EntityRef[], lines: number, truncated: boolean) {
    const db = this.deps.scopes.open(scope);
    const standing = entities.filter((entity) => tombstoneOf(db, entity) === undefined);
    return Promise.all([liveFor(this.deps, scope, standing)]).then(([live]) => ({
      coverage: listCoverage(lines, truncated),
      not_connected: notConnected(this.deps.config, [scope]),
      live,
    }));
  }

  /**
   * With `cache: "read"` the page is the same, a stale cache row stays, and nothing is remembered or summarised. The hash
   * and the summary read the confirmed lines only, so both views share one cache row and no proposal turns into prose.
   */
  async page(scope: string, entity: EntityRef, cache: KnowledgeCache, view: KnowledgeView): Promise<KnowledgePage | null> {
    const asked = parseEntityRef(entity);
    if (asked === null || scopeOfEntityId(asked.id) !== scope) return null;
    const { entity: current } = await this.deps.identity.currentOf(scope, entity);
    const target = parseEntityRef(current);
    if (target === null) return null;
    const db = this.deps.scopes.open(scope);
    const row = loadEntity(db, target.id);
    if (row === undefined || tombstoneOf(db, entityRef(target.id)) !== undefined) return null;
    const limit = this.deps.config.memory.knowledge_page.section_limit;
    const entries = [...(await this.list({ scope, entity: current, includeProposed: true, defaultView: view === "default" }))].sort(newestFirst);
    const scanned = entries.length >= SECTION_SCAN;
    const sections = this.sections(db, target.id, entries, limit, scanned);
    const identifiers = (await this.deps.identity.identifiersOf(scope, current)).filter((i) => i.origin !== "proposed" && i.valid_until === null);
    const shown = Object.values(sections).flatMap((section) => section.items);
    // Filtered before the section limit: in view `all` held proposals would otherwise push confirmed lines out of the hash.
    const confirmedEntries = entries.filter((e) => e.line.trust.level === "confirmed");
    const confirmed = Object.values(this.sections(db, target.id, confirmedEntries, limit, scanned)).flatMap((section) => section.items);
    const input_hash = sha256(JSON.stringify({ entity: current, version: row.version, lines: confirmed.map((line) => [line.ref, line.origin, line.recheck, line.corroborated_by]), identifiers: identifiers.map((i) => [i.kind, i.system, i.value]) }));
    const envelope = await this.envelope(scope, [current], shown.length, Object.values(sections).some((section) => section.truncated));
    const path = pathOf(db, target.id).map((step) => ("redacted" in step ? { ref: step.ref, name: REDACTED_TEXT } : { ref: entityRef(step.id), name: step.name }));
    const cached = this.cached(db, current, input_hash, cache);
    const page: KnowledgePage = {
      ...envelope,
      entity,
      path,
      aliases: aliasesOf(row),
      identifiers: identifiers.map((i) => ({ kind: i.kind, system: i.system, value: i.value })),
      merged_into: current === entity ? null : current,
      summary: cached?.summary ?? null,
      sections,
      built_at: cached?.built_at ?? this.deps.now().toISOString(),
      input_hash,
    };
    if (cached === null && cache === "write") this.remember(db, current, page, shown, confirmed);
    return page;
  }

  /** Sections by kind; a commitment goes to `commitments_by` when its debtor is in the subtree, else to `commitments_to`. */
  private sections(db: Db, id: string, entries: readonly RenderableEntry[], limit: number, scanned: boolean): KnowledgePage["sections"] {
    const inTree = subtree(db, id);
    const of = (kind: EntryKind): RenderableEntry[] => entries.filter((e) => e.line.kind === kind);
    const open = of("commitment").filter((e) => {
      const d = commitmentOf(e);
      return d?.state === "open";
    });
    const by = open.filter((e) => inTree.has(commitmentOf(e)?.debtor ?? ""));
    const lines = (list: readonly RenderableEntry[]): Paged<EntryLine> => paged(list.map((e) => e.line), limit, scanned);
    const out: Record<KnowledgeSection, Paged<EntryLine>> = {
      facts: lines(of("fact")),
      resolutions: lines(of("resolution")),
      commitments_by: lines(by),
      commitments_to: lines(open.filter((e) => !by.includes(e))),
      questions: lines(of("question").filter((e) => questionOf(e)?.state === "open")),
      traits: lines(of("trait")),
      rules: lines(of("rule")),
      notes: lines(of("note")),
      events: lines(of("event")),
    };
    return out;
  }

  private cached(db: Db, entity: EntityRef, hash: string, cache: KnowledgeCache): { built_at: string; summary: KnowledgePage["summary"] } | null {
    const row = db.prepare("SELECT input_hash, built_at, body FROM knowledge_page WHERE entity = ?").get(entity) as { input_hash: string; built_at: string; body: string } | undefined;
    if (row === undefined) return null;
    if (row.input_hash !== hash) {
      if (cache === "read") return null;
      db.prepare("DELETE FROM knowledge_page WHERE entity = ?").run(entity);
      return null;
    }
    const body = JSON.parse(row.body) as { summary: KnowledgePage["summary"] };
    return { built_at: row.built_at, summary: body.summary };
  }

  /**
   * Stores the page's hash and, when switched on, writes the summary in the background: the answer of
   * this read never waits for a model. The model reads only the confirmed lines (architecture.md §17.2 "Marking": prose
   * carries no marker line), and only their refs survive `checkSummary`.
   */
  private remember(db: Db, current: EntityRef, page: KnowledgePage, shown: readonly EntryLine[], confirmed: readonly EntryLine[]): void {
    db.transaction(() => {
      db.prepare("INSERT OR REPLACE INTO knowledge_page (entity, input_hash, built_at, body) VALUES (?, ?, ?, ?)").run(current, page.input_hash, page.built_at, JSON.stringify({ summary: null }));
      const ref = db.prepare("INSERT OR IGNORE INTO knowledge_page_ref (entity, rule) VALUES (?, ?)");
      // the summary may cite a confirmed line the section limit kept off this page: its redaction must purge the row too
      for (const line of [...shown, ...confirmed]) ref.run(current, unversioned(line.ref));
    })();
    const writer = this.deps.summary;
    if (writer === undefined || !this.deps.config.memory.knowledge_page.summary || confirmed.length === 0) return;
    const refs = new Set(confirmed.map((line) => line.ref));
    void writer
      .write(confirmed.map((line) => ({ ref: line.ref, statement: line.statement })))
      .then((sentences) => {
        const summary = checkSummary(sentences, refs);
        // a redaction while the model wrote deleted the row through its refs; this also refuses a ref redacted since
        db.prepare(
          `UPDATE knowledge_page SET body = ? WHERE entity = ? AND input_hash = ?
             AND NOT EXISTS (SELECT 1 FROM knowledge_page_ref r JOIN redaction x ON x.target = r.rule WHERE r.entity = knowledge_page.entity)`,
        ).run(JSON.stringify({ summary }), current, page.input_hash);
      })
      .catch((error: unknown) => this.deps.onSummaryError?.(error));
  }

  /** The current entity of `id` when it exists in `scope` and is not redacted, as `page` requires; null otherwise. */
  private async standing(scope: string, id: string): Promise<{ ref: EntityRef; id: string; db: Db } | null> {
    if (scopeOfEntityId(id) !== scope) return null;
    const { entity: ref } = await this.deps.identity.currentOf(scope, entityRef(id));
    const current = parseEntityRef(ref);
    if (current === null) return null;
    const db = this.deps.scopes.open(scope);
    const gone = (each: string): boolean => loadEntity(db, each) === undefined || tombstoneOf(db, entityRef(each)) !== undefined;
    return gone(id) || gone(current.id) ? null : { ref, id: current.id, db };
  }

  async timeline(scope: string, query: TimelineQuery, view: KnowledgeView): Promise<Timeline> {
    const found = await this.standing(scope, query.entity);
    if (found === null) return { ...(await this.envelope(scope, [], 0, false)), items: [], truncated: false };
    const { ref: current, id, db } = found;
    const entries = await this.list({ scope, entity: current, includeProposed: true, defaultView: view === "default", ...(query.from === undefined ? {} : { from: query.from }), ...(query.to === undefined ? {} : { to: query.to }) });
    const items: Timeline["items"] = [...this.sourcesOf(db, id, query), ...entries.map((entry) => timelineEntry(entry))];
    items.sort((a, b) => a.at.localeCompare(b.at));
    const limit = query.limit ?? TIMELINE_DEFAULT_LIMIT;
    const truncated = items.length > limit || entries.length >= SECTION_SCAN;
    return { ...(await this.envelope(scope, [current], items.length, truncated)), items: items.slice(0, limit), truncated };
  }

  /** Sources linked to the entity or a descendant by a link that counts; a redacted one keeps its frame, not its title. */
  private sourcesOf(db: Db, id: string, query: TimelineQuery): Timeline["items"] {
    const rows = db
      .prepare(
        `SELECT DISTINCT s.id, s.kind, s.title, s.occurred_at, s.fetched_at, s.version FROM link l
           JOIN current_source s ON 'source/' || s.id = l.from_ref
          WHERE l.valid_to IS NULL AND l.origin <> 'proposed'
            AND l.to_ref IN (SELECT 'entity/' || descendant_id FROM entity_closure WHERE ancestor_id = ? UNION SELECT 'entity/' || ?)`,
      )
      .all(id, id) as { id: string; kind: SourceKind; title: string | null; occurred_at: string | null; fetched_at: string; version: number }[];
    return rows.flatMap((row) => {
      const at = row.occurred_at ?? row.fetched_at;
      const day = dayInZone(new Date(at), this.deps.config.zone);
      if ((query.from !== undefined && day < query.from) || (query.to !== undefined && day > query.to)) return [];
      const redacted = markOf(db, `source/${row.id}`) !== undefined;
      return [{ type: "source" as const, at, ref: `source/${row.id}`, source_kind: row.kind, version: row.version, title: redacted ? null : (row.title?.slice(0, 500) ?? null) }];
    });
  }

  /** Whether one of the given role refs stands for `person` now, each ref resolved once through the identity port. */
  private async holderOf(scope: string, person: EntityRef, refs: readonly EntityRef[]): Promise<(...roles: (string | null)[]) => boolean> {
    const distinct = [...new Set(refs)];
    const current = await Promise.all(distinct.map(async (ref) => [ref, (await this.deps.identity.currentOf(scope, ref)).entity] as const));
    const holders = new Set(current.filter(([, now]) => now === person).map(([ref]) => ref));
    holders.add(person);
    return (...roles) => roles.some((role) => role !== null && holders.has(role));
  }

  async open(query: OpenQuery): Promise<OpenItems> {
    const { scope } = query;
    const limit = query.limit ?? OPEN_DEFAULT_LIMIT;
    const entityFound = query.entity === undefined ? undefined : await this.standing(scope, query.entity);
    const personFound = query.person === undefined ? undefined : await this.standing(scope, query.person);
    if (entityFound === null || personFound === null) return { ...(await this.envelope(scope, [], 0, false)), commitments: paged([], limit, false), questions: paged([], limit, false), rechecks: paged([], limit, false), proposals: paged([], limit, false) };
    const entity = entityFound?.ref;
    const person = personFound?.ref;
    const base = { scope, ...(entity === undefined ? {} : { entity }) };
    const pending = query.handoff === "pending";
    const today = todayIn(this.deps.config.zone, this.deps.now());
    const scanned = (list: readonly unknown[]): boolean => list.length >= SECTION_SCAN;
    const commitmentList = await this.list({ ...base, kinds: ["commitment"], states: ["open"], includeProposed: false, ...(pending ? { handoffPending: true } : {}) });
    const questionList = pending ? [] : await this.list({ ...base, kinds: ["question"], states: ["open"], includeProposed: false });
    // A role held by an entity merged into `person` is the person's (docs/memory.md §4); stored refs stay as written.
    const holds = person === undefined ? () => true : await this.holderOf(scope, person, [...commitmentList, ...questionList].flatMap(roleRefs));
    const commitments = commitmentList
      .flatMap((e) => {
        const d = commitmentOf(e);
        if (d === null || !holds(d.debtor, d.creditor)) return [];
        return [{ line: e.line, debtor: d.debtor, creditor: d.creditor, due: d.due, due_basis: d.due_basis, overdue: d.due !== "none" && d.due < today, handed_off: d.handoff }];
      })
      .sort((a, b) => (a.due === "none" ? "9999" : a.due).localeCompare(b.due === "none" ? "9999" : b.due));
    const questions = questionList.flatMap((e) => {
      const d = questionOf(e);
      if (d === null || !holds(d.asked_by, d.asked_of)) return [];
      return [{ line: e.line, asked_by: d.asked_by, asked_of: d.asked_of }];
    });
    const confirmed = pending || person !== undefined ? [] : await this.list({ ...base, includeProposed: false });
    const all = pending || person !== undefined ? [] : await this.list({ ...base, includeProposed: true, openProposalsOnly: true });
    const proposed = all.filter((e) => e.line.origin === "proposed");
    const out = {
      commitments: paged(commitments, limit, scanned(commitmentList)),
      questions: paged(questions, limit, scanned(questionList)),
      rechecks: paged(confirmed.filter((e) => e.line.recheck).map((e) => e.line), limit, scanned(confirmed)),
      proposals: paged([...proposed].sort(newestFirst).map((e) => ({ line: e.line, since: e.line.said_at })), limit, scanned(all)),
    };
    const lines = out.commitments.total + out.questions.total + out.rechecks.total + out.proposals.total;
    const touched = [...(entity === undefined ? [] : [entity]), ...(person === undefined ? [] : [person]), ...out.commitments.items.flatMap((c) => [c.debtor, ...(c.creditor === null ? [] : [c.creditor])])];
    return { ...(await this.envelope(scope, touched, lines, Object.values(out).some((p) => p.truncated))), ...out };
  }
}

/** An event at its own date and precision; every other entry at `said_at`. */
function timelineEntry(entry: RenderableEntry): Timeline["items"][number] {
  if (entry.line.kind === "event") {
    const d = DETAILS.event.safeParse(entry.details);
    if (d.success) return { type: "entry", at: d.data.occurred, precision: d.data.precision, line: entry.line };
  }
  return { type: "entry", at: entry.line.said_at, precision: "instant", line: entry.line };
}
