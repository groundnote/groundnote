import { request as httpRequest } from "node:http";
import { listen, type Listener } from "../../src/http/listen.js";
import type { Db } from "../../src/db/connection.js";
import { decide } from "../../src/decision/decide.js";
import { adopt } from "../../src/decision/policy/adopt.js";
import { DEFAULT_OPTIONS } from "../../src/search/lexical/options.js";
import { openAsk } from "../../src/trust/asks.js";
import { DECIDE_STRUCTURE } from "../memory/identity/support.js";
import { validConfig } from "../support/config.js";
import { insert, jamieSource, NOW, ruleRow, version } from "../support/db.js";
import { DELEGATE_AUD, frontEndKey, proofPayload, signPayload, type ProofInput } from "../support/delegate.js";
import type { Row } from "../support/redaction.js";
import { accessApp, type AppFixture } from "./fixture.js";

export const ANNA = "anna@example.org";
export const REASON = "I need this for the offer to customer North";
export const key = frontEndKey();
/** A minute after the start: a proof issued before the start does not count. */
export const LATER = new Date(NOW.getTime() + 60_000);

export interface Answer {
  status: number;
  body: Record<string, unknown>;
  text: string;
}

export interface SendOptions {
  /** One header line per entry; `null` sends none. */
  proof?: string | string[] | null;
  headers?: Record<string, string>;
  sub?: string;
}

export interface AsksFixture {
  f: AppFixture;
  db: Db;
  /** Sets the clock of the service. */
  at(now: Date): void;
  proof(input?: Partial<ProofInput>): string;
  /** One request over the socket with a fresh proof, unless told otherwise. */
  send(method: "GET" | "POST", path: string, body?: string, options?: SendOptions): Promise<Answer>;
  list(query?: string): Promise<Answer>;
  answer(ask: number, ref: string, answer: "yes" | "no", options?: SendOptions): Promise<Answer>;
}

export const idOf = (seq: number): string => `acme-${String(seq).padStart(4, "0")}`;
export const refOf = (seq: number, n = 1): string => `rule/${idOf(seq)}@${String(n)}`;

/** A classification as the policy stores it: `auto` lets it adopt, else a person reviews. */
function classify(db: Db, seq: number, exceptions: readonly string[], auto: boolean): void {
  const how = auto ? { mode: "autonomous", sender: "internal", sender_basis: "domain", outcome: "auto", reasons: "[]", basis: "class-review:x" } : { mode: "manual", sender: "none", sender_basis: "none", outcome: "review", reasons: '["manual"]', basis: "mode-manual" };
  insert(db, "classification", { rule_id: idOf(seq), version: 1, ruleset: "r1", classes: "[]", exceptions: JSON.stringify(exceptions), patterns: "[]", detector: "[]", model: null, classified_at: NOW.toISOString(), ...how });
}

export interface StatementOptions {
  /** `null`: nothing has classified it. */
  exceptions?: readonly string[] | null;
  /** The policy may adopt it ({@link adoptIt}). */
  auto?: boolean;
  supersedes?: string;
  validFrom?: string;
  /** The version of the source it was filed from: the current one, unless given; `null` leaves the record out, as before scope 0008. */
  sourceVersion?: number | null;
  /** Columns of its version, over everything else. */
  fields?: Row;
}

/** Proposal `seq` with its classification. */
export function propose(db: Db, seq: number, options: StatementOptions = {}): void {
  insert(db, "rule", ruleRow(seq));
  insert(db, "rule_version", version({ rule_id: idOf(seq), statement: `Statement number ${String(seq)}.`, supersedes: options.supersedes ?? null, valid_from: options.validFrom ?? "2026-03-12", ...options.fields }));
  if (options.sourceVersion !== null) {
    db.prepare(
      `INSERT INTO rule_source_check (rule_id, rule_version, source_id, source_version, outcome, at)
       SELECT v.rule_id, 1, s.id, coalesce(?, s.version), 'proposed', ? FROM rule_version v JOIN current_source s ON s.id = v.source_id
       WHERE v.rule_id = ? AND v.version = 1 AND s.kind <> 'manual'`,
    ).run(options.sourceVersion ?? null, NOW.toISOString(), idOf(seq));
  }
  if (options.exceptions !== null) classify(db, seq, options.exceptions ?? [], options.auto === true);
}

/** The policy adopts proposal `seq` into version 2, without a person. */
export function adoptIt(db: Db, seq: number): void {
  const id = db.prepare("SELECT id FROM classification WHERE rule_id = ?").pluck().get(idOf(seq)) as number;
  db.transaction(() => adopt(db, idOf(seq), { id, ruleset: "r1", mode: "autonomous" }, { now: NOW, lexical: DEFAULT_OPTIONS, release: undefined }))();
}

/** An ask as `rule_ask_operator` files it; its id. */
export function ask(db: Db, seq: number, n = 1, at = NOW): number {
  const asked = openAsk(db, { ruleId: idOf(seq), version: n, askedBy: "agent:1", kind: "agent", reason: REASON, now: at, zone: "Europe/Berlin" });
  if (!asked.ok) throw new Error(asked.refusal.code);
  return asked.ask.id;
}

/** An ask row past the checks of `openAsk`, for a statement it would refuse. */
export function askRow(db: Db, seq: number, n = 1): number {
  return Number(insert(db, "trust_ask", { rule_id: idOf(seq), version: n, asked_by: "agent:2", reason: REASON, asked_at: NOW.toISOString() }).lastInsertRowid);
}

/** A person's decision on the approval page. */
export function personDecides(db: Db, seq: number, decision: "confirm" | "reject", n = 1): void {
  const reason = decision === "reject" ? { reason: "not true" } : {};
  const done = decide(db, idOf(seq), { decision, version: n, ...reason } as Parameters<typeof decide>[2], { grantId: "person:1", identity: ANNA, now: NOW, lexical: DEFAULT_OPTIONS, structure: DECIDE_STRUCTURE });
  if (!done.ok) throw new Error(done.error.code);
}

const running: { listener: Listener; f: AppFixture }[] = [];

export async function closeAsks(): Promise<void> {
  for (const { listener, f } of running.splice(0)) {
    await listener.close();
    f.close();
  }
}

/** The public app on a socket, with Anna's grant and a source; `delegate: null` leaves the block out. */
export async function asksApp(options: { delegate?: Record<string, unknown> | null; limits?: Record<string, unknown>; grant?: boolean } = {}): Promise<AsksFixture> {
  let now = NOW;
  const base = validConfig();
  const delegate = options.delegate === null ? {} : { delegate: { aud: DELEGATE_AUD, keys: [key.jwk], scopes: ["acme"], ...options.delegate } };
  const f = await accessApp(["acme", "beta"], {
    now: () => now,
    config: { access: { ...(base.access as Record<string, unknown>), ...delegate }, ...(options.limits === undefined ? {} : { limits: options.limits }) },
  });
  now = LATER;
  const listener = await listen(f.app.fetch, "127.0.0.1", 0);
  running.push({ listener, f });
  if (options.grant !== false) f.person(ANNA, ["acme", "beta"], ["read", "decide"]);
  const db = f.stores.scopes.open("acme");
  insert(db, "source", jamieSource({ sender: "bo@example.org", link: "https://example.org/m1" }));

  const proof = (input: Partial<ProofInput> = {}): string => signPayload(proofPayload({ at: now, ...input }), key);
  const send: AsksFixture["send"] = (method, path, body = "", sent = {}) =>
    new Promise((resolve, reject) => {
      const signed = sent.proof === undefined ? proof({ method, path, body, ...(sent.sub === undefined ? {} : { sub: sent.sub }) }) : sent.proof;
      const headers = { ...(body === "" ? {} : { "content-type": "application/json", "content-length": String(Buffer.byteLength(body)) }), ...(signed === null ? {} : { "x-groundnote-proof": signed }), ...sent.headers };
      const request = httpRequest({ host: "127.0.0.1", port: listener.port, path, method, headers, agent: false }, (response) => {
        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer) => chunks.push(chunk));
        response.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          resolve({ status: response.statusCode ?? 0, body: JSON.parse(text) as Record<string, unknown>, text });
        });
      });
      request.on("error", reject);
      request.end(body);
    });
  return {
    f,
    db,
    at: (next) => {
      now = next;
    },
    proof,
    send,
    list: (query = "scope=acme") => send("GET", `/v1/asks?${query}`),
    answer: (id, ref, answer, sent) => send("POST", `/v1/asks/${String(id)}/answer`, JSON.stringify({ scope: "acme", ref, answer }), sent),
  };
}
