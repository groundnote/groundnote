import { storeAndRefresh } from "../../src/decision/policy/source-refresh.js";
import { SourceRequest } from "../../src/domain/source-schemas.js";
import { jsonLogger } from "../../src/log.js";
import type { PassageHead } from "../../src/search/schemas.js";
import type { PassageCheck, PassageCheckHead, PassageCheckResult, SearchOutput } from "../../src/search/search.js";
import { NOW } from "../support/db.js";
import { searchScopes, SETTINGS, type run } from "./support.js";

/** Invented page; the heading path and text are what a Notion connector would store. */
export const PAGE = "notion:4a4a4a4a-1b1b-4c2c-8d3d-5e5e5e5e5e5e";
export const EDITED = "2026-03-10T08:00:00.000Z";
export const log = jsonLogger(() => undefined);

export const passageHeads = (r: Awaited<ReturnType<typeof run>>): PassageHead[] => r.bundles.flatMap((b) => (b.head.kind === "passage" ? [b.head] : []));

/** Invented pages beside `PAGE`, each with a passage on hooks; `a1…01` is a page of the FakeNotion fixture. */
export const PAGES = ["a1000000-0000-4000-8000-000000000001", "a1000000-0000-4000-8000-000000000002", "a1000000-0000-4000-8000-000000000003", "a1000000-0000-4000-8000-000000000004"];

export function storePage(w: ReturnType<typeof searchScopes>, uuid: string, title: string, text: string, link: string | null = `https://www.notion.so/${uuid}`): void {
  const request = SourceRequest.parse({
    scope: "acme",
    source: { kind: "notion", id: `notion:${uuid}`, title, occurred_at: EDITED, sender: null, link },
    segments: [{ start_s: 0, speaker: null, text }],
    attachments: [],
  });
  const stored = storeAndRefresh(w.acme, request, { feeder: "connector:acme-notion", now: NOW, search: SETTINGS, approval: undefined, release: undefined, agentEmails: new Set<string>(), log });
  if (!stored.ok) throw new Error(stored.conflict);
}

export function fourPages() {
  const w = searchScopes();
  PAGES.forEach((uuid, i) => {
    storePage(w, uuid, `Seite ${String(i + 1)}`, `Haken Nummer ${String(i + 1)} liegen im Regal ${String(i + 1)}.`);
  });
  return w;
}

/** A check port that answers every head with `answer` and records what it was asked. */
export function fakeCheck(answer: (head: PassageCheckHead) => PassageCheckResult | Promise<PassageCheckResult>, limit = 3, timeoutMs = 1000): PassageCheck & { asked: PassageCheckHead[][] } {
  const asked: PassageCheckHead[][] = [];
  return {
    limit,
    timeoutMs,
    asked,
    check: (heads) => {
      asked.push([...heads]);
      return Promise.all(heads.map((head) => Promise.resolve(answer(head))));
    },
  };
}

export function withCheck(check: PassageCheck): SearchOutput {
  return { thresholds: { relevance_conversation: 0.3, relevance_proactive: 0.5 }, notConnected: () => [], live: () => Promise.resolve([]), check };
}

export const CHECKED_AT = "2026-03-13T00:00:00.000Z";
export const loggedCheck = (w: ReturnType<typeof searchScopes>, id: string): unknown =>
  (JSON.parse(w.acme.prepare("SELECT stages FROM search_log WHERE id = ?").pluck().get(id) as string) as { check?: unknown }).check;
