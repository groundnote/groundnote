import type { Context, Hono } from "hono";
import { z } from "zod";
import type { SealedConfig } from "../config/sealed.js";
import type { Db } from "../db/connection.js";
import { ScopeLockedError, ScopeNotCreatedError, type ScopeStore } from "../db/scope-store.js";
import { capIssues } from "../domain/schemas.js";
import type { Logger } from "../log.js";
import { verificationReport } from "../sealed/attestations.js";
import type { PinnedChains, SealedContext } from "../sealed/chain.js";
import { draftEpoch, DraftRequest, listEpochs, sealingHead, submitEpoch, submitPinConfirm, type EpochOut } from "../sealed/chain-store.js";
import { readIntegrityReport, type ReportFs, type ReportRead } from "../sealed/integrity-report.js";
import { draftManifest, newestManifest, submitManifest, type ManifestSubmitCode } from "../sealed/manifest-store.js";
import { verifySshSignature } from "../sealed/ssh-signature.js";
import { ManifestSignature, ManifestText, SshPublicKey } from "../sealed/statements.js";

/** The `sealed` block as the service runs it; null when the block is absent, and then every route answers `sealed-off`. */
export interface SealedOps {
  config: SealedConfig;
  instance: string;
  /** The image path `IMAGE_SSH_KEYGEN`, checked once at start (`resolveSshKeygen`). */
  keygen: string;
  /** How the report of `sealed.integrity.report_dir` is read (`nodeReportFs` in production). */
  reportFs: ReportFs;
}

export interface SealedRouteDeps {
  sealed: SealedOps | null;
  ops: { db: Db };
  scopes: ScopeStore;
  log: Logger;
  now: () => Date;
}

/** `GET /ops/sealed/:scope/chain`. */
export interface ChainAnswer {
  instance: string;
  scope: string;
  tier: "standard" | "strict";
  epochs: EpochOut[];
  /** Per chain the newest epoch with pin evidence (`sealingHead`, D423): the only one a blob may go to; null without one. */
  sealing_head: { strict: number | null; standard: number | null };
}

const Submit = z.object({ statement: z.string().min(1), signature: z.string().min(1) }).strict();
const ConfirmTarget = z.object({ tier: z.enum(["standard", "strict"]), epoch: z.string().regex(/^[1-9]\d{0,8}$/).transform(Number) }).strict();

function fail(status: number, error: string, extra: object = {}): Response {
  return Response.json({ error, ...capIssues(extra) }, { status });
}

async function body(c: Context): Promise<unknown> {
  try {
    return await c.req.json();
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
}

type Resolved = { ok: true; sealed: SealedOps; scope: string; tier: "standard" | "strict"; ctx: SealedContext } | { ok: false; response: Response };

/** Off without the block; a scope outside `sealed.scopes` has no chain; a scope without a file has nothing to store into. */
function resolveScope(deps: SealedRouteDeps, scope: string): Resolved {
  const sealed = deps.sealed;
  if (sealed === null) return { ok: false, response: fail(409, "sealed-off") };
  const tier = Object.hasOwn(sealed.config.scopes, scope) ? sealed.config.scopes[scope]?.tier : undefined;
  if (tier === undefined) return { ok: false, response: fail(409, "sealed-scope-off") };
  if (!deps.scopes.exists(scope)) return { ok: false, response: fail(400, "scope-unknown") };
  return { ok: true, sealed, scope, tier, ctx: { keygen: sealed.keygen, instance: sealed.instance, scope } };
}

/** The report of this moment; without `sealed.integrity` there is none to read (`absent`). */
export function readSealedReport(sealed: SealedOps, now: Date): ReportRead {
  const dir = sealed.config.integrity?.report_dir;
  if (dir === undefined) return { ok: false, code: "sealed-manifest-report-missing", reason: "absent" };
  return readIntegrityReport(dir, sealed.reportFs, now);
}

/** Per scope of `sealed.scopes` with a scope file, its heads (`sealingHead()`); a locked scope throws. */
function manifestHeads(scopes: ScopeStore, sealed: SealedOps): Map<string, PinnedChains> {
  const heads = new Map<string, PinnedChains>();
  for (const scope of Object.keys(sealed.config.scopes)) if (scopes.exists(scope)) heads.set(scope, sealingHead(scopes.open(scope)));
  return heads;
}

/** Every key of a holder: each registered `auth_key` and each `signing_key` of a recipient of a stored head. */
function holderKeys(ops: Db, heads: ReadonlyMap<string, PinnedChains>): SshPublicKey[] {
  const auth = (ops.prepare("SELECT auth_key FROM key_holder").all() as { auth_key: string }[]).map((row) => SshPublicKey.parse(row.auth_key));
  const recipients = [...heads.values()].flatMap((head) => [...(head.strict?.set.recipients ?? []), ...(head.standard?.set.recipients ?? [])]);
  return [...auth, ...recipients.flatMap((recipient) => ("signing_key" in recipient ? [recipient.signing_key] : []))];
}

const ManifestSubmitBody = z.object({ statement: ManifestText, signatures: z.array(ManifestSignature).min(1).max(512) }).strict();

const MANIFEST_STATUS: Readonly<Record<ManifestSubmitCode, 400 | 409>> = {
  "sealed-statement-not-canonical": 400,
  "sealed-statement-invalid": 400,
  "sealed-wrong-instance": 400,
  "sealed-statement-future": 400,
  "sealed-manifest-scope-signature": 400,
  "sealed-signature-malformed": 400,
  "sealed-not-a-signer": 400,
  "sealed-signature-invalid": 400,
  "sealed-chain-fork": 409,
  "sealed-manifest-seq": 409,
  "sealed-head-moved": 409,
};

/** A scope file locked until restart answers `503 scope-locked`, as the verification route does. */
function unlessLocked(answer: () => Response | Promise<Response>): Promise<Response> {
  const locked = (error: unknown): Response => {
    if (error instanceof ScopeLockedError || error instanceof ScopeNotCreatedError) return fail(503, "scope-locked");
    throw error;
  };
  try {
    return Promise.resolve(answer()).catch(locked);
  } catch (error) {
    return Promise.resolve(locked(error));
  }
}

/**
 * The integrity manifest over the ops socket (16.16, 4f-1c): the draft from the report of this moment, the newest stored
 * manifest, and the submit, which stores only through `src/sealed/manifest-store.ts`, one at a time.
 */
function registerSealedManifest(app: Hono, deps: SealedRouteDeps): void {
  let queue: Promise<unknown> = Promise.resolve();

  app.post("/ops/sealed/manifest/draft", (c) => {
    const sealed = deps.sealed;
    if (sealed === null) return fail(409, "sealed-off");
    const now = deps.now();
    const read = readSealedReport(sealed, now);
    if (!read.ok) return fail(503, read.code, { reason: read.reason });
    return unlessLocked(() => {
      const heads = manifestHeads(deps.scopes, sealed);
      const draft = draftManifest({ ops: deps.ops.db, instance: sealed.instance, report: read.report, heads, now });
      if (!draft.ok) return fail(409, draft.code);
      const perScope = [...heads].map(([scope, head]) => ({ scope, strict: head.strict?.set.epoch ?? null, standard: head.standard?.set.epoch ?? null }));
      return c.json({ namespace: "groundnote-sealed-manifest", seq: draft.seq, statement: draft.statement, heads: perScope }, 200);
    });
  });

  app.get("/ops/sealed/manifest", (c) => {
    if (deps.sealed === null) return fail(409, "sealed-off");
    return c.json({ manifest: newestManifest(deps.ops.db) }, 200);
  });

  app.post("/ops/sealed/manifest", async (c) => {
    const sealed = deps.sealed;
    if (sealed === null) return fail(409, "sealed-off");
    if (sealed.config.integrity === undefined) return fail(503, "sealed-manifest-report-missing", { reason: "absent" });
    const parsed = ManifestSubmitBody.safeParse(await body(c));
    if (!parsed.success) return fail(400, "validation-failed", { issues: parsed.error.issues });
    const run = queue.then(() =>
      unlessLocked(async () => {
        const ctx = { keygen: sealed.keygen, instance: sealed.instance, now: deps.now(), verify: verifySshSignature };
        const heads = (): Map<string, PinnedChains> => manifestHeads(deps.scopes, sealed);
        const result = await submitManifest({ ops: deps.ops.db, ctx, heads, holderKeys: () => holderKeys(deps.ops.db, heads()), ...parsed.data });
        if (!result.ok) {
          deps.log.info("sealed-manifest-refused", { code: result.code });
          return fail(MANIFEST_STATUS[result.code], result.code);
        }
        deps.log.info("sealed-manifest-stored", { seq: result.seq });
        return c.json({ seq: result.seq, statement_sha256: result.sha256 }, 201);
      }),
    );
    queue = run.catch(() => undefined);
    return run;
  });
}

/**
 * `sealed chain draft|submit|show|export` over the ops socket (architecture.md §16.5, D421), and the interactive holder's
 * pin confirmation (D423). Draft and show write nothing; submit and confirm store only through `src/sealed/chain-store.ts`.
 */
export function registerSealed(app: Hono, deps: SealedRouteDeps): void {
  registerSealedManifest(app, deps);

  app.get("/ops/sealed/:scope/chain", (c) => {
    const resolved = resolveScope(deps, c.req.param("scope"));
    if (!resolved.ok) return resolved.response;
    const db = deps.scopes.open(resolved.scope);
    const head = sealingHead(db);
    const sealing = { strict: head.strict?.set.epoch ?? null, standard: head.standard?.set.epoch ?? null };
    const answer: ChainAnswer = { instance: resolved.sealed.instance, scope: resolved.scope, tier: resolved.tier, epochs: listEpochs(db), sealing_head: sealing };
    return c.json(answer, 200);
  });

  // What doctor reads for `sealed-unverified`, `sealed-verify-failed`, `sealed-blob-partly-readable` (16.14 4e-1) and `sealed-dates-unbound` (4e-1b).
  app.get("/ops/sealed/:scope/verification", (c) => {
    const resolved = resolveScope(deps, c.req.param("scope"));
    if (!resolved.ok) return resolved.response;
    try {
      return c.json({ scope: resolved.scope, ...verificationReport(deps.scopes.open(resolved.scope), resolved.scope) }, 200);
    } catch (error) {
      if (error instanceof ScopeLockedError || error instanceof ScopeNotCreatedError) return fail(503, "scope-locked");
      throw error;
    }
  });

  app.post("/ops/sealed/:scope/chain/draft", async (c) => {
    const resolved = resolveScope(deps, c.req.param("scope"));
    if (!resolved.ok) return resolved.response;
    const parsed = DraftRequest.safeParse(await body(c));
    if (!parsed.success) return fail(400, "validation-failed", { issues: parsed.error.issues });
    const db = deps.scopes.open(resolved.scope);
    const draft = draftEpoch({ db, ctx: resolved.ctx, config: resolved.sealed.config, scopeTier: resolved.tier, request: parsed.data, now: deps.now() });
    if (!draft.ok) return fail(409, draft.code);
    return c.json({ scope: resolved.scope, tier: draft.tier, epoch: draft.epoch, statement: draft.text, namespace: "groundnote-sealed-set" }, 200);
  });

  app.post("/ops/sealed/:scope/chain", async (c) => {
    const resolved = resolveScope(deps, c.req.param("scope"));
    if (!resolved.ok) return resolved.response;
    const parsed = Submit.safeParse(await body(c));
    if (!parsed.success) return fail(400, "validation-failed", { issues: parsed.error.issues });
    const db = deps.scopes.open(resolved.scope);
    const signed = { bytes: Buffer.from(parsed.data.statement, "utf8"), signature: parsed.data.signature };
    const result = await submitEpoch({ db, ctx: resolved.ctx, scopeTier: resolved.tier, signed, now: deps.now() });
    if (!result.ok) {
      deps.log.info("sealed-epoch-refused", { scope: resolved.scope, code: result.code });
      return fail(409, result.code);
    }
    deps.scopes.recordWrite(resolved.scope);
    const { stored } = result;
    deps.log.info("sealed-epoch-stored", { scope: resolved.scope, tier: stored.tier, epoch: stored.epoch });
    return c.json({ scope: resolved.scope, tier: stored.tier, epoch: stored.epoch, signer_fingerprint: stored.signerFingerprint, signer_role: stored.signerRole }, 201);
  });

  app.post("/ops/sealed/:scope/chain/:tier/:epoch/confirm", async (c) => {
    const resolved = resolveScope(deps, c.req.param("scope"));
    if (!resolved.ok) return resolved.response;
    const target = ConfirmTarget.safeParse({ tier: c.req.param("tier"), epoch: c.req.param("epoch") });
    if (!target.success) return fail(400, "validation-failed", { issues: target.error.issues });
    const parsed = Submit.safeParse(await body(c));
    if (!parsed.success) return fail(400, "validation-failed", { issues: parsed.error.issues });
    const db = deps.scopes.open(resolved.scope);
    const signed = { bytes: Buffer.from(parsed.data.statement, "utf8"), signature: parsed.data.signature };
    const result = await submitPinConfirm({ db, ctx: resolved.ctx, ...target.data, signed, now: deps.now() });
    if (!result.ok) {
      deps.log.info("sealed-pin-confirm-refused", { scope: resolved.scope, code: result.code });
      return fail(result.code === "sealed-epoch-unknown" ? 404 : 409, result.code);
    }
    deps.scopes.recordWrite(resolved.scope);
    const { stored } = result;
    deps.log.info("sealed-pin-confirm-stored", { scope: resolved.scope, tier: stored.tier, epoch: stored.epoch });
    return c.json({ scope: resolved.scope, tier: stored.tier, epoch: stored.epoch, holder: stored.holder }, 201);
  });
}
