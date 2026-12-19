import type { Config } from "../../config/file.js";
import { ENTRY_KINDS } from "../../config/memory/kinds.js";
import type { Db } from "../../db/connection.js";
import { parseRuleRef } from "../../domain/ids.js";
import { checkQuote, type QuoteCheck } from "../../domain/quote-check.js";
import { searchSettings } from "../../domain/rules.js";
import type { Logger } from "../../log.js";
import { isPassageHead, SearchRequest } from "../../search/schemas.js";
import { search, searchOutputOf, type RerankSearchStage, type SearchCaller } from "../../search/search.js";
import type { SearchStage } from "../../search/stage.js";
import { RULE_NOT_REDACTED } from "../../domain/redacted.js";
import { hits } from "./match.js";
import type { UseHead, UseQuotePort, UseRecordPort, UseSearchPort } from "./measure.js";

/** eval/nutzen/SCHNITT.md §2.3: an agent's search over MCP; `message` for an incoming mail. */
export const USE_CALLER: SearchCaller = { grantId: "service:nutzen", kind: "service", channel: "mcp" };
/** What an agent gets by default; the measure reads ranks 1–5. */
export const USE_LIMIT = 10;

export interface UseSearchDeps {
  config: Config;
  /** Stage b of the instance. */
  b: SearchStage | null;
  /**
   * Stage c: absent on the watch's own searches (no external model on real data, SCHNITT §6); only the explicit
   * comparison run `eval:nutzen run --stages abc` passes it, to measure JEV models against each other (V-29).
   */
  c?: RerankSearchStage | null;
  log: Logger;
}

/** The tally key of a stage c state, as eval/semantic counts it: `ran`, or the state and its reason. */
function stageCKey(state: { state: string; reason: string | null }): string {
  return state.state === "ran" ? "ran" : `${state.state}: ${state.reason ?? ""}`;
}

/** The real `search()` over one open scope file, with stages a and b (c only when passed) and the clock of the case. */
export function useSearchPort(db: Db, deps: UseSearchDeps): UseSearchPort {
  const settings = searchSettings(deps.config);
  const output = searchOutputOf(deps.config);
  return {
    async search(scope, text, purpose, now, proposals) {
      const request = SearchRequest.parse({
        scopes: [scope],
        text,
        limit: USE_LIMIT,
        cross_scope: false,
        as_of: null,
        // the default request has no key: the default view of §17.2 (V5), not the explicit `false`
        ...(proposals ? { include_proposals: true } : {}),
        kinds: [...ENTRY_KINDS],
        ...(purpose === "message" ? { purpose } : {}),
      });
      const answer = await search({ scopes: { open: () => db }, settings, stages: { b: deps.b, c: deps.c ?? null }, now: () => now, log: deps.log, output }, USE_CALLER, request);
      const heads = answer.bundles.map(({ head }): UseHead =>
        isPassageHead(head)
          ? { ref: head.ref, passage: true, source: { kind: head.source.kind, id: head.source.id, quote: head.text, redacted: false }, trust: null, status: null, reranker: head.rank.reranker }
          : {
              ref: head.ref,
              passage: false,
              source: { kind: head.source.kind, id: head.source.id, quote: head.source.quote, redacted: head.source.redacted !== undefined },
              trust: head.trust.level,
              status: head.status,
              reranker: head.rank.reranker,
            },
      );
      return { heads, stageB: answer.stages.b.state, stageC: stageCKey(answer.stages.c), abstained: answer.abstained?.reason ?? null, coverage: answer.coverage };
    },
  };
}

/** The stored second of a jamie statement: read from its row, never parsed back from the formatted offset. */
function timestampOf(db: Db, ref: string): number | null {
  const parsed = parseRuleRef(ref);
  if (parsed === null) return null;
  const row = db
    .prepare("SELECT timestamp_s FROM rule_version WHERE rule_id = ? AND version = coalesce(?, (SELECT max(version) FROM rule_version WHERE rule_id = ?))")
    .get(parsed.id, parsed.version, parsed.id) as { timestamp_s: number | null } | undefined;
  return row?.timestamp_s ?? null;
}

/**
 * Whether the scope file holds the statement at all: a current version of its source that is neither rejected nor
 * redacted and hits it by §2.1. Visibility is not asked (held proposals, expiry): this separates "not on record" from
 * "on record, not found", whatever the search may show.
 */
export function useRecordPort(db: Db): UseRecordPort {
  const quotesOf = db.prepare(
    `SELECT c.quote FROM rule r JOIN current_version c ON c.rule_id = r.id WHERE c.source_id = ? AND c.status <> 'rejected' AND ${RULE_NOT_REDACTED}`,
  );
  return {
    holds(expected) {
      const rows = quotesOf.all(expected.source.id) as { quote: string }[];
      return rows.some((row) => hits({ id: expected.source.id, quote: row.quote }, expected));
    },
  };
}

/** `checkQuote` against the scope file, as intake checked the quote when it was filed. */
export function useQuotePort(db: Db): UseQuotePort {
  return {
    check(head): QuoteCheck {
      const { kind, id, quote } = head.source;
      if (kind === "mail" || kind === "chat") return checkQuote(db, { kind, id, quote });
      if (kind !== "jamie") return "source-unknown";
      const timestamp = timestampOf(db, head.ref);
      return timestamp === null ? "not-found" : checkQuote(db, { kind, id, quote, timestamp_s: timestamp });
    },
  };
}
