import type { Context, Hono } from "hono";
import { z } from "zod";
import type { SealedConfig } from "../config/sealed.js";
import { ScopeLockedError, ScopeNotCreatedError, type ScopeStore } from "../db/scope-store.js";
import { capIssues } from "../domain/schemas.js";
import type { Logger } from "../log.js";
import { verificationReport } from "../sealed/attestations.js";
import type { SealedContext } from "../sealed/chain.js";
import { draftEpoch, DraftRequest, listEpochs, sealingHead, submitEpoch, submitPinConfirm, type EpochOut } from "../sealed/chain-store.js";

/** The `sealed` block as the service runs it; null when the block is absent, and then every route answers `sealed-off`. */
export interface SealedOps {
  config: SealedConfig;
  instance: string;
  /** The image path `IMAGE_SSH_KEYGEN`, checked once at start (`resolveSshKeygen`). */
  keygen: string;
}

export interface SealedRouteDeps {
  sealed: SealedOps | null;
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

/**
 * `sealed chain draft|submit|show|export` over the ops socket (architecture.md §16.5, D421), and the interactive holder's
 * pin confirmation (D423). Draft and show write nothing; submit and confirm store only through `src/sealed/chain-store.ts`.
 */
export function registerSealed(app: Hono, deps: SealedRouteDeps): void {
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
