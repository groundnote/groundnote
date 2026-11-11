import { z } from "zod";
import { checkAccess, logAccess } from "../../auth/scope-check.js";
import { ScopeName } from "../../config/scope-name.js";
import { sealedMeta } from "../../sealed/meta.js";
import { SealedKind, Subject } from "../../sealed/statements.js";
import { commitSeal, prepareSeal, sealSerialized, type SealCode, type SealContext } from "../../sealed/store.js";
import { callerOf, type App, type RouteDeps } from "../app.js";
import { ApiError, readJson } from "../errors.js";

const Day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine((day) => new Date(`${day}T00:00:00Z`).toISOString().startsWith(day), { message: "not a calendar day" });

const CreateValue = z
  .object({ scope: ScopeName, kind: SealedKind, subject: Subject, value: z.string().min(1).max(512), valid_until: Day.optional() })
  .strict();

const STATUS: Readonly<Record<SealCode, 400 | 404 | 409>> = {
  "sealed-kind-unknown": 400,
  "sealed-form-mismatch": 400,
  "sealed-valid-until-not-allowed": 400,
  "sealed-subject-type": 400,
  "sealed-subject-unresolved": 400,
  "sealed-subject-unknown": 404,
  "sealed-subject-archived": 409,
  redacted: 409,
  "sealed-no-sealing-head": 409,
  "sealed-kind-floor": 409,
  "sealed-head-moved": 409,
  "sealed-entry-moved": 409,
};

/** Path and code of each issue, never its `input` or a message that could quote the value. */
function issuesOf(error: z.ZodError): { path: (string | number)[]; code: string }[] {
  return error.issues.map((issue) => ({ path: issue.path.filter((key) => typeof key !== "symbol"), code: issue.code }));
}

/**
 * `POST /v1/sealed` for a value (architecture.md §16.10, §16.13 3b; api, right `sealed-write`): seals it to the sealing
 * head of its chain and answers 201 with `SealedMeta`. Off without the `sealed` block; the grant's scope is checked before
 * the scope's sealed state. No answer and no log line holds the value.
 */
export function registerSealedRoutes(app: App, deps: RouteDeps): void {
  app.post("/v1/sealed", async (c) => {
    const caller = callerOf(c);
    const sealed = deps.config.sealed;
    if (sealed === undefined) throw new ApiError(409, "sealed-off");
    const parsed = CreateValue.safeParse(await readJson(c));
    if (!parsed.success) throw new ApiError(400, "validation-failed", { issues: issuesOf(parsed.error) });
    const request = parsed.data;
    const access = checkAccess(caller, { operation: "seal", scopes: [request.scope], crossScope: false }, deps);
    const db = access.dbs.get(request.scope);
    if (db === undefined) throw new Error("checked scope has no handle");
    const scopeTier = Object.hasOwn(sealed.scopes, request.scope) ? sealed.scopes[request.scope]?.tier : undefined;
    if (scopeTier === undefined) throw new ApiError(409, "sealed-scope-off");

    const ctx: SealContext = { scope: request.scope, scopeTier, config: sealed };
    const input = {
      kind: request.kind,
      subject: request.subject,
      content: { form: "value" as const, value: request.value },
      ...(request.valid_until === undefined ? {} : { validUntil: request.valid_until }),
      origin: caller.grant.kind === "person" ? ("person" as const) : ("service" as const),
      createdBy: caller.grant.id,
    };
    const outcome = await sealSerialized(request.scope, async () => {
      const prepared = await prepareSeal(db, ctx, input, { encrypt: deps.sealEncrypt });
      if (!prepared.ok) return prepared;
      const at = deps.now();
      return db.transaction(() => {
        const committed = commitSeal(db, ctx, prepared.prepared, at);
        const refs = committed.ok ? [committed.sealed.ref.slice("groundnote:".length)] : [];
        logAccess([db], { caller, operation: "seal", outcome: committed.ok ? 201 : STATUS[committed.code], crossScope: false, refs, at });
        if (!committed.ok) return committed;
        const meta = sealedMeta(db, request.scope, committed.sealed.entryId, 1);
        if (meta === undefined) throw new Error("sealed version without meta after its commit");
        return { ok: true as const, meta };
      })();
    });
    if (!outcome.ok) throw new ApiError(STATUS[outcome.code], outcome.code);
    deps.scopes.recordWrite(request.scope);
    return c.json(outcome.meta, 201);
  });
}
