import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { REDACTED_TEXT } from "../../src/db/redaction-columns.js";
import { releasingHolders, renderOperation } from "../../src/ops/cli-sealed-op.js";
import { visible } from "../../src/ops/cli-io.js";
import { canonicalJson, epochSha256 } from "../../src/sealed/chain.js";
import { openPinStore } from "../../src/sealed/pin-store.js";
import type { RecipientSet, SealedOperation } from "../../src/sealed/statements.js";
import { seedEntity } from "../graph/support.js";
import { recipientEntry, signStatement, sshKey, tagRecipient, type SshTestKey } from "../helpers/sealed-keys.js";
import { NOW, tempDir } from "../support/db.js";
import { chainKeys, pinEpoch, standardSet, strictSet, type ChainKeys } from "../support/sealed-chain.js";
import { accessApp, AUD, body, type AppFixture } from "../http/fixture.js";
import { run, stdinOf, URL_BASE } from "./support/cli-harness.js";

// `groundnote sealed op` against the in-process host (architecture.md §16.14 4c). Names, notes and keys are invented.

const ANNA = "anna@example.org";
const NOTE = "Erfundene Notiz zur Steuererklärung";
const DAY = 24 * 60 * 60 * 1000;
const SEALED = {
  scopes: { acme: { tier: "standard" } },
  kinds: { "tax-id": { form: "value", min_tier: "strict" } },
  purposes: { "tax-filing": { basis: "art-6-1-c" } },
};

/** An operation as the renderer takes it; only its shape matters, nothing is signed. */
const OP_SHAPE: SealedOperation = {
  v: 1, instance: "inst-a", scope: "acme", op: "op-abcdef123456", purpose: { code: "tax-filing", note: NOTE },
  refs: [{ ref: "groundnote:sealed/acme/s0001@1", kind: "tax-id", subject: { type: "entity", ref: "entity/e0001" }, subject_label: "Erika Beispiel" }],
  requesters: ["service:3"], sinks: ["display"], max_releases: 2, not_after: "2026-11-06T12:00:00.000Z", created_at: "2026-11-05T12:00:00.000Z",
};

let keys: ChainKeys;
let stranger: SshTestKey;
beforeAll(async () => {
  keys = await chainKeys();
  stranger = sshKey("ed25519");
});

const open: AppFixture[] = [];
afterEach(() => {
  vi.useRealTimers();
  for (const f of open.splice(0)) f.close();
});

type Edit = (op: SealedOperation) => SealedOperation;

interface Host {
  f: AppFixture;
  op: string;
  ref: string;
  jwt: string;
  home: string;
  pins: string;
  posts: string[];
  /** Changes the statement the host answers on `GET`, never what it stored: a faulty or hostile host. */
  edit: { fn: Edit | null };
}

async function host(tier: "standard" | "strict" = "standard"): Promise<Host> {
  const f = await accessApp(["acme"], { config: { instance: "inst-a", sealed: { ...SEALED, scopes: { acme: { tier } } } }, now: () => new Date() });
  f.person(ANNA, ["acme"], ["read", "sealed-write", "sealed-release"]);
  open.push(f);
  const db = f.stores.scopes.open("acme");
  const entity = seedEntity(db, { name: "Erika Beispiel", type: "person", status: "active" });
  await pinEpoch(db, keys, strictSet(keys, 1, { "tax-id": "strict" }));
  // The host runs on the real clock here, since the signer tool reads its own; the token outlives the fixture's NOW.
  const shift = Math.floor((Date.now() - NOW.getTime()) / 1000);
  const jwt = await f.sign({ email: ANNA }, { aud: AUD.api, issuedAtInS: shift - 60, expiresInS: shift + 3600 });
  const headers = { "cf-access-jwt-assertion": jwt, "content-type": "application/json" };
  const created = await f.app.request("/v1/sealed", { method: "POST", headers, body: JSON.stringify({ scope: "acme", kind: "tax-id", subject: { type: "entity", ref: `entity/${entity}` }, value: "ERFUNDEN-4431" }) });
  const { ref } = (await body(created)) as { ref: string };
  const draft = { scope: "acme", purpose: { code: "tax-filing", note: NOTE }, refs: [{ ref }], requesters: ["service:3"], sinks: ["display"], max_releases: 2, not_after: new Date(Date.now() + DAY).toISOString() };
  const drafted = await f.app.request("/v1/sealed/operations", { method: "POST", headers, body: JSON.stringify(draft) });
  expect(drafted.status).toBe(201);
  const { op } = (await body(drafted)) as { op: string };
  return { f, op, ref, jwt, home: tempDir("groundnote-signer-home-"), pins: pinStore([strictSet(keys, 1, { "tax-id": "strict" })]), posts: [], edit: { fn: null } };
}

/** A pin store as `sealed chain pin` leaves it. */
function pinStore(sets: RecipientSet[]): string {
  const root = tempDir("groundnote-pins-");
  const dir = join(root, "inst-a", "acme");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  for (const tier of ["strict", "standard"] as const) {
    const own = sets.filter((set) => set.tier === tier);
    if (own.length > 0) writeFileSync(join(dir, `${tier}.jsonl`), own.map((set) => `${JSON.stringify({ tier, epoch: set.epoch, sha256: epochSha256(canonicalJson(set)), set })}\n`).join(""), { mode: 0o600 });
  }
  return root;
}

function fetchOf(h: Host): typeof fetch {
  return async (input, init) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    if (init?.method === "POST") h.posts.push(url.pathname);
    const response = await h.f.app.request(`${url.pathname}${url.search}`, init);
    const edit = h.edit.fn;
    if (init?.method !== "GET" || edit === null || response.status !== 200 || !url.pathname.startsWith("/v1/sealed/operations/")) return response;
    const answer = (await response.json()) as { statement: string };
    return Response.json({ ...answer, statement: canonicalJson(edit(JSON.parse(answer.statement) as SealedOperation)) });
  };
}

function signArgs(h: Host, command: "sign" | "revoke", key: SshTestKey = keys.online): string[] {
  return ["sealed", "op", command, h.op, "--scope", "acme", "--instance", "inst-a", "--key", key.path, "--pin-dir", h.pins];
}

function cli(h: Host, argv: string[], typed = "ja", env: Record<string, string> = {}) {
  return run(argv, { env: { GROUNDNOTE_URL: URL_BASE, GROUNDNOTE_API_ACCESS_JWT: h.jwt, ...env }, fetch: fetchOf(h), home: h.home, stdin: stdinOf(typed) });
}

function signedRow(h: Host): unknown {
  return h.f.stores.scopes.open("acme").prepare("SELECT count(*) AS n FROM sealed_operation_signature WHERE op = ?").get(h.op);
}

describe("groundnote sealed op sign", () => {
  // The clock is set, so not_after (the clock plus one day) falls in winter and in summer time on every run.
  for (const [clock, shown] of [
    ["2026-12-01T10:00:00.000Z", "not_after: 2026-12-02T10:00:00.000Z = 02.12.2026, 11:00:00 MEZ (Europe/Berlin)"],
    ["2027-06-01T10:00:00.000Z", "not_after: 2027-06-02T10:00:00.000Z = 02.06.2027, 12:00:00 MESZ (Europe/Berlin)"],
  ] as const) {
    it(`new → sign → stored: shows the signed values and the marked requester, then signs after ja (clock ${clock})`, async () => {
      vi.useFakeTimers({ toFake: ["Date"], now: new Date(clock) });
      const h = await host();
      const r = await cli(h, signArgs(h, "sign"));
      expect([r.code, r.err.split("\n").at(-2)]).toEqual([0, expect.stringMatching(/^signed op-[a-z0-9]{12} of acme as online signer SHA256:/)]);
      expect(r.err).toContain("requesters (stated by the host): service:3");
      expect(r.err).toContain(`note: "${NOTE}"`);
      expect(r.err).toMatch(/max_releases: 2 per holder; at most 2 over the 1 releasing holders of the pinned chains/);
      expect(r.err.split("\n")).toContain(shown);
      expect(signedRow(h)).toEqual({ n: 1 });
    });
  }

  it("new drafts through the route with the body it takes, and refuses --max-releases outside 1 to 50 before the host is asked", async () => {
    const h = await host();
    const bodies: unknown[] = [];
    const notAfter = new Date(Date.now() + DAY).toISOString();
    const argv = (max: string) => ["sealed", "op", "new", "--scope", "acme", "--purpose", "tax-filing", "--note", NOTE, "--ref", h.ref, "--requester", "service:3", "--requester", "person:1", "--sink", "display", "--max-releases", max, "--not-after", notAfter, "--json"];
    const recording: typeof fetch = (input, init) => {
      if (typeof init?.body === "string") bodies.push(JSON.parse(init.body) as unknown);
      return fetchOf(h)(input, init);
    };
    const r = await run(argv("50"), { env: { GROUNDNOTE_URL: URL_BASE, GROUNDNOTE_API_ACCESS_JWT: h.jwt }, fetch: recording, home: h.home });
    expect(r.code).toBe(0);
    const answer = JSON.parse(r.out) as { op: string; scope: string; not_after: string };
    expect([answer.op, answer.scope, answer.not_after]).toEqual([expect.stringMatching(/^op-[a-z0-9]{12}$/) as unknown, "acme", notAfter]);
    expect(bodies).toEqual([{ scope: "acme", purpose: { code: "tax-filing", note: NOTE }, refs: [{ ref: h.ref }], requesters: ["service:3", "person:1"], sinks: ["display"], max_releases: 50, not_after: notAfter }]);
    for (const max of ["0", "51", "99", "5x"]) {
      const refused = await run(argv(max), { env: { GROUNDNOTE_URL: URL_BASE, GROUNDNOTE_API_ACCESS_JWT: h.jwt }, fetch: recording, home: h.home });
      expect([refused.code, refused.calls.length], max).toEqual([2, 0]);
    }
    expect(bodies).toHaveLength(1);
  });

  it("shows the bound over the releasing holders: a floored tax-id counts no always-on holder, in a strict and in a standard scope", async () => {
    const strict = await host("strict");
    const r1 = await cli(strict, signArgs(strict, "sign"), "nein");
    expect(r1.err).toContain("max_releases: 2 per holder; at most 2 over the 1 releasing holders of the pinned chains");
    const standard = await host("standard");
    standard.pins = pinStore([strictSet(keys, 1, { "tax-id": "strict" }), standardSet(keys, 1, 1)]);
    const r2 = await cli(standard, signArgs(standard, "sign"), "nein");
    expect(r2.err).toContain("max_releases: 2 per holder; at most 2 over the 1 releasing holders of the pinned chains");
  });

  it("counts distinct interactive holders of both chains, and the always-on holder only for a kind without a floor", () => {
    const store = (sets: RecipientSet[]) => openPinStore({ root: pinStore(sets), instance: "inst-a", scope: "acme", create: false });
    const strict = strictSet(keys, 1, { "tax-id": "strict" });
    const both = store([strict, standardSet(keys, 1, 1)]);
    expect(releasingHolders(both, strict, ["tax-id"])).toBe(1);
    expect(releasingHolders(both, strict, ["tax-id", "id-card-no"])).toBe(2);
    const i2 = recipientEntry("interactive", tagRecipient(), sshKey("ecdsa").publicKey);
    const split = { ...strict, recipients: [keys.interactive, i2, keys.recoveryHolder] };
    expect(releasingHolders(store([split, standardSet(keys, 1, 1)]), split, ["id-card-no"])).toBe(3);
    expect(renderOperation({ ...OP_SHAPE, max_releases: 5 }, 3)).toContain("max_releases: 5 per holder; at most 15 over the 3 releasing holders of the pinned chains");
  });

  it("raises sealed-host-behind-pin and sealed-chain-fork with exit 3 against the host's sealing head, and signs nothing", async () => {
    const behind = await host();
    behind.pins = pinStore([strictSet(keys, 1, { "tax-id": "strict" }), strictSet(keys, 2, { "tax-id": "strict" })]);
    const fork = await host();
    fork.pins = pinStore([strictSet(keys, 1)]);
    for (const [h, alarm] of [[behind, "sealed-host-behind-pin"], [fork, "sealed-chain-fork"]] as const) {
      const r = await cli(h, signArgs(h, "sign"));
      expect([r.code, r.err.split(":")[0]]).toEqual([3, `ALARM ${alarm}`]);
      expect([h.posts, signedRow(h)]).toEqual([[], { n: 0 }]);
    }
  });

  it("signs nothing without ja", async () => {
    const h = await host();
    const r = await cli(h, signArgs(h, "sign"), "jo");
    expect([r.code, r.err.split("\n").at(-2)]).toEqual([1, "sealed-op-declined: no ja typed; nothing signed"]);
    expect([h.posts, signedRow(h)]).toEqual([[], { n: 0 }]);
  });

  it("catches a draft the host changed between show and sign: the shown bytes are signed, the host's stored ones refuse them", async () => {
    const h = await host();
    h.edit.fn = (op) => ({ ...op, max_releases: 9 });
    const r = await cli(h, signArgs(h, "sign"));
    expect(r.err).toContain("max_releases: 9 per holder");
    expect([r.code, r.err.split("\n").at(-2)]).toEqual([1, expect.stringMatching(/^sealed-signature-invalid/)]);
    expect(signedRow(h)).toEqual({ n: 0 });
  });

  it("raises sealed-instance-mismatch with exit 3 for another instance and signs nothing", async () => {
    const h = await host();
    h.edit.fn = (op) => ({ ...op, instance: "inst-b" });
    const r = await cli(h, signArgs(h, "sign"));
    expect([r.code, r.err]).toEqual([3, "ALARM sealed-instance-mismatch: the operation names instance inst-b, this is inst-a; nothing signed\n"]);
    expect(h.posts).toEqual([]);
  });

  it("refuses 7 days + 1 ms after created_at and a created_at beyond the clock plus 5 minutes", async () => {
    for (const edit of [
      (op: SealedOperation) => ({ ...op, created_at: new Date(Date.now() - 60_000).toISOString(), not_after: new Date(Date.now() - 60_000 + 7 * DAY + 1).toISOString() }),
      (op: SealedOperation) => ({ ...op, created_at: new Date(Date.now() + 6 * 60_000).toISOString() }),
    ]) {
      const h = await host();
      h.edit.fn = edit;
      const r = await cli(h, signArgs(h, "sign"));
      expect([r.code, r.err.split(":")[0]]).toEqual([1, "sealed-operation-lifetime"]);
      expect(h.posts).toEqual([]);
    }
  });

  it("refuses bytes that are not canonical", async () => {
    const h = await host();
    const inner = fetchOf(h);
    const r = await run(signArgs(h, "sign"), {
      env: { GROUNDNOTE_URL: URL_BASE, GROUNDNOTE_API_ACCESS_JWT: h.jwt }, home: h.home, stdin: stdinOf("ja"),
      fetch: async (input, init) => {
        const response = await inner(input, init);
        if (init?.method !== "GET") return response;
        const answer = (await response.json()) as { statement: string };
        return Response.json({ ...answer, statement: `${answer.statement} ` });
      },
    });
    expect([r.code, r.err.split(":")[0]]).toEqual([1, "sealed-statement-not-canonical"]);
  });

  it("refuses the redaction marker as label", async () => {
    const h = await host();
    h.edit.fn = (op) => ({ ...op, refs: op.refs.map((entry) => ({ ...entry, subject_label: REDACTED_TEXT })) });
    const r = await cli(h, signArgs(h, "sign"));
    expect([r.code, r.err.split(":")[0]]).toEqual([1, "sealed-op-label-redacted"]);
  });

  it("refuses a sid in its own lock list", async () => {
    const h = await host();
    const dir = join(h.home, ".config", "groundnote", "sealed-signer", "inst-a", "acme");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const lock = signStatement(keys.online, "groundnote-sealed-revoke", { v: 1, instance: "inst-a", scope: "acme", action: "lock", target: "s0001", at: new Date().toISOString() });
    writeFileSync(join(dir, "revocations.jsonl"), `${JSON.stringify({ statement: Buffer.from(lock.bytes).toString("utf8"), signature: lock.signature })}\n`, { mode: 0o600 });
    const r = await cli(h, signArgs(h, "sign"));
    expect([r.code, r.err.split(":")[0]]).toEqual([1, "sealed-op-sid-revoked"]);
  });

  it("refuses a scope without a pinned strict epoch, a key outside it and an SSH session, before the host is asked", async () => {
    const empty = await host();
    empty.pins = pinStore([]);
    const outside = await host();
    const session = await host();
    const results = [await cli(empty, signArgs(empty, "sign")), await cli(outside, signArgs(outside, "sign", stranger)), await cli(session, signArgs(session, "sign"), "ja", { SSH_CONNECTION: "192.0.2.1 50000 192.0.2.2 22" })];
    expect(results.map((r) => [r.code, r.err.split(":")[0], r.calls.length])).toEqual([[1, "sealed-pin-behind", 0], [1, "sealed-operation-signer", 0], [1, "sealed-op-forwarded-agent", 0]]);
  });

  it("makes RLO, LRI, ZWJ, C0 and C1 visible in note, subject_label, sealed_label and named.by before anything is shown", async () => {
    const h = await host();
    const odd = "Er\u202Eika\u2066 B\u200Deis\u0007pi\u0085el\u001B[2J";
    h.edit.fn = (op) => ({ ...op, purpose: { ...op.purpose, note: odd }, refs: op.refs.map((entry) => ({ ...entry, subject_label: odd, sealed_label: odd, named: { by: odd, at: op.created_at } })) });
    const r = await cli(h, signArgs(h, "sign"), "nein");
    const shown = "Er[U+202E]ika[U+2066] B[U+200D]eis[U+0007]pi[U+0085]el[U+001B][2J";
    expect(r.err).toContain(`note: "${shown}"`);
    expect(r.err).toContain(`label (from the host): "${shown}"`);
    expect(r.err).toContain(`! SEALED LABEL, differs from the current one: "${shown}"`);
    expect(r.err).toContain(`named by "${shown}"`);
    for (const raw of ["\u202E", "\u2066", "\u200D", "\u0007", "\u0085", "\u001B"]) expect(r.err.includes(raw), raw.codePointAt(0)?.toString(16)).toBe(false);
    expect(visible("a\tb\nc")).toBe("a[U+0009]b[U+000A]c");
  });

  it("cuts a run of combining marks to 30, shows blank runs and odd spaces, and lets no host text forge a line", () => {
    expect(visible(`e${"́".repeat(100)}x`)).toBe(`e${"́".repeat(30)}[+70 marks]x`);
    expect(visible(`a${"́".repeat(31)}b${"̀".repeat(32)}`)).toBe(`a${"́".repeat(30)}[+1 marks]b${"̀".repeat(30)}[+2 marks]`);
    expect(visible("a  b c d")).toBe("a[U+0020][U+0020]b[U+00A0]c d");
    const forged = `x"\nmax_releases: 1 per holder`;
    const lines = renderOperation({ ...OP_SHAPE, purpose: { code: "tax-filing", note: forged }, refs: OP_SHAPE.refs.map((entry) => ({ ...entry, subject_label: forged, named: { by: forged, at: OP_SHAPE.created_at } })) }, 1).join("\n").split("\n");
    expect(lines.filter((line) => line.trimStart().startsWith("max_releases"))).toEqual(["max_releases: 2 per holder; at most 2 over the 1 releasing holders of the pinned chains"]);
    expect(lines).toContain(String.raw`note: "x\"[U+000A]max_releases: 1 per holder"`);
  });

  it("stops with sealed-signer-state-corrupt on a line that is no JSON, and refuses a signer directory others may write", async () => {
    const h = await host();
    const dir = join(h.home, ".config", "groundnote", "sealed-signer", "inst-a", "acme");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(join(dir, "revocations.jsonl"), "{not json\n", { mode: 0o600 });
    const r1 = await cli(h, signArgs(h, "sign"));
    expect([r1.code, r1.err.split(":")[0]]).toEqual([1, "sealed-signer-state-corrupt"]);
    writeFileSync(join(dir, "revocations.jsonl"), "", { mode: 0o600 });
    chmodSync(join(h.home, ".config", "groundnote", "sealed-signer", "inst-a"), 0o777);
    const r2 = await cli(h, signArgs(h, "sign"));
    expect([r2.code, r2.err.split(":")[0]]).toEqual([1, "sealed-pin-store-permissions"]);
  });

  it("checks the signer directories also when no revocation was kept yet", async () => {
    const h = await host();
    const instance = join(h.home, ".config", "groundnote", "sealed-signer", "inst-a");
    mkdirSync(instance, { recursive: true, mode: 0o700 });
    chmodSync(instance, 0o777);
    const r = await cli(h, signArgs(h, "sign"));
    expect([r.code, r.err.split(":")[0]]).toEqual([1, "sealed-pin-store-permissions"]);
    expect(signedRow(h)).toEqual({ n: 0 });
  });
});

describe("groundnote sealed op revoke and show", () => {
  it("revokes once, keeps the revocation in its own state and warns for a holder without an address in direct.json", async () => {
    const h = await host();
    const r = await cli(h, [...signArgs(h, "revoke"), "--json"]);
    expect(r.code).toBe(0);
    expect(JSON.parse(r.out)).toMatchObject({ op: h.op, receipts_missing: [keys.interactive.holder] });
    expect(r.err).toContain(`WARNING sealed-revoke-unreceipted: no valid receipt for its current state from ${keys.interactive.holder} (no-address)`);
    expect(r.err).toContain("holder stop");
    const kept = readFileSync(join(h.home, ".config", "groundnote", "sealed-signer", "inst-a", "acme", "revocations.jsonl"), "utf8").trim().split("\n");
    expect(kept.map((line) => (JSON.parse((JSON.parse(line) as { statement: string }).statement) as { action: string; target: string }))).toEqual([expect.objectContaining({ action: "revoke-op", target: h.op })]);
    expect(h.f.stores.scopes.open("acme").prepare("SELECT count(*) AS n FROM sealed_operation_revoke").get()).toEqual({ n: 1 });
  });

  it("a broken direct.json leaves every holder unreceipted with its code and still sends the revocation to the host (S4)", async () => {
    const h = await host();
    const instance = join(h.home, ".config", "groundnote", "sealed-signer", "inst-a");
    mkdirSync(instance, { recursive: true, mode: 0o700 });
    writeFileSync(join(instance, "direct.json"), "{kein json", { mode: 0o600 });
    const r = await cli(h, [...signArgs(h, "revoke"), "--json"]);
    expect(r.code).toBe(0);
    expect(JSON.parse(r.out)).toMatchObject({ op: h.op, receipts_missing: [keys.interactive.holder] });
    expect(r.err).toContain(`from ${keys.interactive.holder} (signer-state: sealed-signer-state-corrupt)`);
    expect(h.f.stores.scopes.open("acme").prepare("SELECT count(*) AS n FROM sealed_operation_revoke").get()).toEqual({ n: 1 });
    chmodSync(join(instance, "direct.json"), 0o644);
    const wide = await cli(h, [...signArgs(h, "revoke"), "--json"]);
    expect(wide.err).toContain(`from ${keys.interactive.holder} (signer-state: sealed-pin-store-permissions)`);
  });

  it("show renders the stored statement without control characters", async () => {
    const h = await host();
    const r = await cli(h, ["sealed", "op", "show", h.op, "--scope", "acme"]);
    expect(r.code).toBe(0);
    expect(r.err).toContain("requesters (stated by the host): service:3");
    expect(r.err).toContain("not checked against your pin");
  });
});
