import { chmodSync, copyFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { ContextPack } from "../../../src/contracts/extraction.js";
import { ExtractedEntry } from "../../../src/contracts/kinds.js";
import { OpenItems, Timeline } from "../../../src/contracts/output.js";
import { FakeEntryReadPort, FakeExtractionProbe, FakeIdentityPort, FakeKnowledgeReadPort } from "../../../src/contracts/fakes/index.js";
import type { Db } from "../../../src/db/connection.js";
import type { ScopeFacts } from "../../../src/quality/facts.js";
import { QualityGate } from "../../../src/quality/gate.js";
import type { NightDeps, OpenedSuites } from "../../../src/quality/night.js";
import type { SearchProbe } from "../../../src/quality/suites.js";
import { validFixture } from "../../fixtures/contracts/index.js";
import { opsDbWith, scopeDbWith } from "../../helpers/migrate-with.js";
import { NOW, tempDir } from "../../support/db.js";

/** Invented data only, from the contract fixtures; ids carry the prefix `gq-fixture-`. */
export const PACK = validFixture("extraction/context-pack", "first-version", ContextPack);
export const QUOTE = "schickst du bis Freitag die Preisliste an den Einkauf";

const RESULT = validFixture("extraction/extraction-result", "list-with-new-handle", z.object({ entries: z.tuple([ExtractedEntry]) }).loose());
export const COMMITMENT: ExtractedEntry = RESULT.entries[0];

export function gateDb(): { db: Db; gate: QualityGate } {
  const db = opsDbWith([]);
  return { db, gate: new QualityGate(db) };
}

export function writeSet(dir: string, scope: string, suites: Record<string, unknown[]>): void {
  mkdirSync(join(dir, scope), { recursive: true });
  for (const [name, cases] of Object.entries(suites)) writeFileSync(join(dir, scope, `${name}.json`), JSON.stringify({ version: 1, cases }));
}

export function evalDir(): string {
  const dir = tempDir("groundnote-eval-");
  chmodSync(dir, 0o700);
  return dir;
}

export const captureCase = { id: "gq-fixture-capture-1", pack: PACK, expected: [{ kind: "commitment", quote: QUOTE }] };
export const searchCases = [
  { id: "gq-fixture-search-1", text: "Wer schickt die Preisliste?", relevant: ["rule/acme-0001"] },
  { id: "gq-fixture-search-2", text: "Wie heißt der Hund?", relevant: [] },
];

export class StubSearch implements SearchProbe {
  constructor(private readonly answers: Record<string, readonly string[]> = { "Wer schickt die Preisliste?": ["rule/acme-0001@1"] }) {}

  search(_scope: string, text: string): Promise<readonly string[]> {
    return Promise.resolve(this.answers[text] ?? []);
  }
}

export function facts(over: Partial<ScopeFacts> = {}): ScopeFacts {
  return { superseded: () => new Set(), adoption: () => [], proposals: () => 0, repeats: () => ({ same_source: { numerator: 0, denominator: 0 }, other_source: { numerator: 0, denominator: 0 } }), ...over };
}

export function suites(over: Partial<OpenedSuites> = {}): OpenedSuites {
  return {
    probe: new FakeExtractionProbe([COMMITMENT]),
    identity: new FakeIdentityPort(),
    knowledge: new FakeKnowledgeReadPort(validFixture("output/open-items", "nothing", OpenItems), validFixture("output/timeline", "empty", Timeline)),
    entries: new FakeEntryReadPort(),
    search: new StubSearch(),
    facts: facts(),
    close: () => undefined,
    ...over,
  };
}

/** A night over a real scope file; `copyFileSync` stands in for the snapshot worker. */
export function nightDeps(dir: string, gate: QualityGate, open: NightDeps["open"]): NightDeps {
  const scope = scopeDbWith([]);
  const file = scope.name;
  scope.close();
  return {
    gate,
    now: () => NOW,
    zone: "Europe/Berlin",
    evalDir: dir,
    workDir: tempDir("groundnote-quality-work-"),
    snapshot: (source, target) => {
      copyFileSync(source, target);
      return Promise.resolve();
    },
    scopeFile: () => file,
    scopes: ["acme"],
    open,
    fingerprint: () => "a".repeat(64),
  };
}
