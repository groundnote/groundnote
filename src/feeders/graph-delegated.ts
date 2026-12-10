import { randomUUID } from "node:crypto";
import type { GraphDelegatedFeederConfig } from "../config/feeders.js";
import { RunnerCounters, type MemoryRunner, type MemoryRunnerStatus, type RunnerDeps } from "../connectors/runtime/runner.js";
import { countItems, cursorOf, itemOf, saveItem, setCursorOf, type Owner } from "../connectors/runtime/state.js";
import type { Db } from "../db/connection.js";
import { dayBoundsInZone, dayInZone } from "../domain/time.js";
import {
  graphClient,
  ownsMailbox,
  pollDeviceCode,
  refreshDelegated,
  startDeviceCode,
  type AccessToken,
  type GraphChatMessage,
  type GraphClient,
  type GraphFailure,
  type LoginCode,
} from "./graph-client.js";
import { fetchMail } from "./graph-worker.js";
import { buildChatRequest, noteDropped, noteReplaced, openScope, storeRequest, type IngestDeps } from "./ingest.js";
import type { Sighting } from "../trust/sightings.js";
import { FeederCounters } from "./ops-tables.js";
import type { LoginStarted, LoginState } from "../ops/schemas.js";
import type { TokenBinding, TokenVault, VaultCode } from "./token-vault.js";

/**
 * Way 2 of docs/m365.md: one person's own mailbox over an app the company already has. The person signs in
 * once by device code (`groundnote feeders login <id>`); the service keeps the refresh token in the token
 * vault and polls with delta queries, since a webhook needs a public address and an app-only subscription.
 * Mails go through the same `fetchMail` and `buildMailRequest` as the `graph` feeder, so origin and the
 * internal rules are the same: `feeder:<id>`, and internal only through the authentication headers
 * (approval-modes.md §4). A cursor moves only after what it covers was stored.
 */

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;
/** A first run reads this far back and no further; older mail comes through `sources import`. */
const FIRST_SYNC_MS = 7 * DAY_MS;
/** A restarted delta run reads from the last success minus this. */
const RESTART_OVERLAP_MS = HOUR_MS;
/** docs/feeders.md §7: a chat day is stored this long after it closed. */
const DAY_CLOSE_DELAY_MS = HOUR_MS;
/** docs/feeders.md §10.2: `hasAttachments` with an empty list waits this long, then the mail is refused. */
const ATTACHMENTS_DEADLINE_MS = HOUR_MS;

const STREAM = { success: "success", polled: "polled", chats: "chats" } as const;
const deltaStream = (folder: string): string => `delta:${folder}`;

/** Failures of one mail that the next run would meet again unchanged. */
const PERMANENT: ReadonlySet<string> = new Set(["invalid", "forbidden", "bad-link"]);

type Step = { ok: true } | { ok: false; code: string; retryAtMs: number | null };
const OK: Step = { ok: true };

export interface DelegatedLogin {
  start(): Promise<{ ok: true; started: LoginStarted } | { ok: false; code: string }>;
  poll(loginId: string): Promise<LoginState>;
}

export interface DelegatedRunner extends MemoryRunner {
  readonly feederId: string;
  readonly login: DelegatedLogin;
}

export function delegatedOwner(feederId: string): Owner {
  return `feeder:${feederId}`;
}

function failureStep(failure: GraphFailure, nowMs: number): Step {
  switch (failure.kind) {
    case "rate-limited": {
      const retry = failure.retry;
      return { ok: false, code: "rate-limited", retryAtMs: retry === null ? null : "atS" in retry ? retry.atS * 1000 : nowMs + retry.afterS * 1000 };
    }
    case "unreachable":
      return { ok: false, code: failure.code, retryAtMs: null };
    case "forbidden":
      return { ok: false, code: "forbidden", retryAtMs: null };
    case "bad-link":
      return { ok: false, code: "graph-bad-link", retryAtMs: null };
    default:
      return { ok: false, code: failure.kind, retryAtMs: null };
  }
}

/** A stored delta link Graph no longer reads: start over from the last success (docs/feeders.md §10.1). */
function linkExpired(failure: GraphFailure | { ok: false; kind: "not-found" }): boolean {
  return failure.kind === "not-found" || (failure.kind === "unreachable" && ["http-400", "http-404", "http-410"].includes(failure.code));
}

export interface DelegatedDeps extends RunnerDeps {
  vault: TokenVault;
}

export function graphDelegatedRunner(feeder: GraphDelegatedFeederConfig, deps: DelegatedDeps): DelegatedRunner {
  const owner = delegatedOwner(feeder.id);
  const counters = new RunnerCounters();
  /** GUIDs compare without case: the config may write them upper case, Microsoft writes them lower case. */
  const sameTenant = (tid: string): boolean => tid.toLowerCase() === feeder.tenant_id.toLowerCase();
  const binding: TokenBinding = { feeder: feeder.id, tenant_id: feeder.tenant_id, client_id: feeder.client_id, mailbox: feeder.mailbox };
  const ingest: IngestDeps = { ops: deps.ops, scopes: deps.scopes, config: deps.config, now: deps.now, log: deps.log, counters: new FeederCounters(deps.now, deps.log), listener: deps.listener, release: deps.release, ...(deps.standing === undefined ? {} : { standing: deps.standing }) };
  /** The code of the last token failure; reported before any other, cleared by the next token that works. */
  let loginFailure: LoginCode | VaultCode | "wrong-account" | "token-unwritable" | null = null;
  let runFailure: string | null = null;
  let notBeforeMs = 0;
  const pendingAttachments = new Map<string, number>();

  /** The token source of the client: the vault's refresh token, renewed and stored again when Microsoft rotates it. */
  async function accessToken(): Promise<AccessToken> {
    const stored = await deps.vault.read(binding);
    if (!stored.ok) {
      loginFailure = stored.code;
      return { ok: false, kind: "auth-failed" };
    }
    const grant = await refreshDelegated({ tenantId: feeder.tenant_id, clientId: feeder.client_id, refreshToken: stored.token.refresh_token, chats: feeder.chats, fetch: deps.fetch });
    if (!grant.ok) {
      if (grant.kind === "login") {
        loginFailure = grant.code;
        deps.log.warn("graph-delegated-login-required", { feeder: feeder.id, code: grant.code });
        return { ok: false, kind: "auth-failed" };
      }
      return grant;
    }
    // The tenant is fixed in the token URL; an id token, when Microsoft sends one, must also name the tenant and the person signed in.
    if ((grant.tenantId !== null && !sameTenant(grant.tenantId)) || (grant.userId !== null && grant.userId !== stored.token.user_id)) {
      loginFailure = "wrong-account";
      return { ok: false, kind: "auth-failed" };
    }
    loginFailure = null;
    if (grant.refreshToken !== null && grant.refreshToken !== stored.token.refresh_token) {
      const written = await deps.vault.write({ ...stored.token, refresh_token: grant.refreshToken, obtained_at: deps.now().toISOString() });
      if (!written.ok) {
        // The stored token stays valid until it expires; the next renewal tries to write again, and doctor shows the code.
        loginFailure = written.code;
        deps.log.error("graph-delegated-token-unwritable", { feeder: feeder.id, code: written.code });
      }
    }
    return { ok: true, value: grant.accessToken, expiresInS: grant.expiresInS };
  }

  let client: GraphClient = graphClient({ tokens: accessToken, fetch: deps.fetch, now: deps.now });

  function refused(code: string): Step {
    counters.count(`refused_${code}`);
    deps.log.info("graph-delegated-mail-refused", { feeder: feeder.id, code });
    return OK;
  }

  async function takeMail(db: Db, id: string, folder: "inbox" | "sentitems"): Promise<Step> {
    const externalId = `graph:${id}`;
    if (itemOf(deps.ops, owner, externalId)?.state === "present") {
      counters.count("message_known");
      return OK;
    }
    const fetched = await fetchMail(client, feeder.mailbox, id, {
      scope: feeder.scope,
      limits: deps.config.limits,
      onReplaced: (n) => {
        noteReplaced(deps, feeder.id, "graph-mail", n);
      },
      onNoText: (reason) => {
        counters.count(`attachment_${reason}`);
      },
    });
    const nowMs = deps.now().getTime();
    switch (fetched.kind) {
      case "gone":
        counters.count("message_vanished");
        return OK;
      case "final":
        return refused(fetched.code);
      case "failure":
      case "attachments-unread":
        // An answer a retry cannot change is passed with a count, or one mail would hold the folder's cursor for good.
        if (PERMANENT.has(fetched.failure.kind)) return refused(`mail-${fetched.failure.kind}`);
        return failureStep(fetched.failure, nowMs);
      case "attachments-pending": {
        const first = pendingAttachments.get(id) ?? nowMs;
        pendingAttachments.set(id, first);
        if (nowMs - first < ATTACHMENTS_DEADLINE_MS) return { ok: false, code: "attachments-pending", retryAtMs: null };
        pendingAttachments.delete(id);
        return refused("attachments-missing");
      }
      case "request": {
        pendingAttachments.delete(id);
        const request = fetched.request;
        // The id came from the delta of this very folder, read with the token bound to this mailbox (`ownsMailbox`).
        const sighting: Sighting = folder === "sentitems" ? { mailbox: feeder.mailbox, folder: "sent", proof: "graph-delta", textForm: fetched.textForm } : { mailbox: feeder.mailbox, folder: "received" };
        const outcome = storeRequest(ingest, feeder.id, db, request, { sighting });
        if (outcome.kind === "conflict") return refused(`conflict-${outcome.reason}`);
        counters.count(outcome.kind === "foreign-copy" ? "foreign_copy" : outcome.stored.created ? "stored" : "unchanged");
        saveItem(deps.ops, owner, { external_id: externalId, scope: feeder.scope, source_id: request.source.id, state: "present" }, deps.now());
        return OK;
      }
    }
  }

  /** One folder from its stored delta link, or from a date on the first run and after a lost link. */
  async function syncFolder(db: Db, folder: "inbox" | "sentitems"): Promise<Step> {
    const stored = cursorOf(deps.ops, owner, deltaStream(folder));
    const success = cursorOf(deps.ops, owner, STREAM.success);
    const since = success === null ? new Date(deps.now().getTime() - FIRST_SYNC_MS) : new Date(Date.parse(success) - RESTART_OVERLAP_MS);
    let listed = await client.mailFolderDelta(feeder.mailbox, folder, stored ?? since);
    if (!listed.ok && stored !== null && linkExpired(listed)) {
      counters.count("delta_restart");
      listed = await client.mailFolderDelta(feeder.mailbox, folder, since);
    }
    if (!listed.ok) return listed.kind === "not-found" ? { ok: false, code: "folder-not-found", retryAtMs: null } : failureStep(listed, deps.now().getTime());
    for (const id of listed.value.ids) {
      const step = await takeMail(db, id, folder);
      if (!step.ok) return step;
    }
    // A run stopped at its limit is not a success: a restart must still read from before the unread rest.
    if (listed.value.next !== null) partial = true;
    const next = listed.value.next ?? listed.value.delta;
    if (next !== null) setCursorOf(deps.ops, owner, deltaStream(folder), next, deps.now());
    return OK;
  }

  /** Closed zone days only, each chat and day one source: the same shape as the `graph` feeder's chat days (§7). */
  async function syncChats(db: Db): Promise<Step> {
    const zone = deps.config.zone;
    const now = deps.now();
    const closedUntil = dayBoundsInZone(dayInZone(new Date(now.getTime() - DAY_CLOSE_DELAY_MS), zone), zone).start;
    const stored = cursorOf(deps.ops, owner, STREAM.chats);
    if (stored === null) {
      // A new feeder starts with the day it first ran; older chats are not read.
      setCursorOf(deps.ops, owner, STREAM.chats, dayBoundsInZone(dayInZone(now, zone), zone).start.toISOString(), now);
      return OK;
    }
    const from = new Date(stored);
    if (closedUntil.getTime() <= from.getTime()) return OK;
    const chats = await client.myChats();
    if (!chats.ok) return chats.kind === "not-found" ? OK : failureStep(chats, now.getTime());
    for (const chat of chats.value) {
      const last = chat.lastMessagePreview?.createdDateTime;
      if (last === undefined || last === null || Date.parse(last) < from.getTime()) continue;
      const messages = await client.chatMessagesOf(chat.id, from);
      if (!messages.ok) {
        if (messages.kind === "not-found") continue;
        return failureStep(messages, now.getTime());
      }
      const days = new Map<string, GraphChatMessage[]>();
      for (const message of messages.value) {
        const created = Date.parse(message.createdDateTime);
        if (message.messageType !== "message" || created < from.getTime() || created >= closedUntil.getTime()) continue;
        const day = dayInZone(new Date(created), zone);
        days.set(day, [...(days.get(day) ?? []), message]);
      }
      if (days.size === 0) continue;
      const members = await client.chatMembers(chat.id);
      if (!members.ok) {
        if (members.kind === "not-found") continue;
        return failureStep(members, now.getTime());
      }
      for (const [day, dayMessages] of days) {
        const externalId = `chat:${chat.id}/${day}`;
        const known = itemOf(deps.ops, owner, externalId);
        const built = buildChatRequest({ scope: feeder.scope, day, chat: chat.id, sourceId: known?.source_id ?? null, messages: dayMessages, members: members.value, limits: deps.config.limits });
        if (!built.ok) {
          counters.count(built.code === "empty" ? "chat_day_empty" : `refused_${built.code}`);
          continue;
        }
        noteReplaced(deps, feeder.id, "graph-chat-day", built.replaced);
        noteDropped(ingest, feeder.id, built.dropped);
        const outcome = storeRequest(ingest, feeder.id, db, built.request);
        if (outcome.kind === "conflict") {
          counters.count(`refused_conflict-${outcome.reason}`);
          continue;
        }
        counters.count(outcome.kind === "foreign-copy" ? "foreign_copy" : outcome.stored.created ? "chat_day_stored" : "chat_day_unchanged");
        saveItem(deps.ops, owner, { external_id: externalId, scope: feeder.scope, source_id: built.request.source.id, state: "present" }, deps.now());
      }
    }
    setCursorOf(deps.ops, owner, STREAM.chats, closedUntil.toISOString(), deps.now());
    return OK;
  }

  /** Set by a folder that stopped at its limit in this pass. */
  let partial = false;

  async function fetchChanges(): Promise<Step> {
    partial = false;
    const db = openScope(deps, feeder.scope);
    if (db === null) return { ok: false, code: "scope-unavailable", retryAtMs: null };
    for (const folder of feeder.folders) {
      const step = await syncFolder(db, folder);
      if (!step.ok) return step;
    }
    return feeder.chats ? syncChats(db) : OK;
  }

  function due(): boolean {
    const at = cursorOf(deps.ops, owner, STREAM.polled);
    return at === null || deps.now().getTime() - Date.parse(at) >= feeder.poll_minutes * MINUTE_MS;
  }

  async function pass(): Promise<void> {
    const started = deps.now();
    if (started.getTime() < notBeforeMs || !due()) return;
    const step = await fetchChanges();
    setCursorOf(deps.ops, owner, STREAM.polled, started.toISOString(), deps.now());
    if (step.ok) {
      if (!partial) setCursorOf(deps.ops, owner, STREAM.success, started.toISOString(), deps.now());
      runFailure = null;
      return;
    }
    runFailure = step.code;
    if (step.retryAtMs !== null) notBeforeMs = step.retryAtMs;
    counters.count(`failed_${step.code}`);
    deps.log.warn("graph-delegated-run-failed", { feeder: feeder.id, code: loginFailure ?? step.code });
  }

  /** Device codes being signed in, by a random id; at most one per feeder, the newest wins. */
  let login: { id: string; deviceCode: string; expiresAtMs: number; intervalS: number; nextPollMs: number } | null = null;

  async function finishLogin(grant: { accessToken: string; refreshToken: string | null; tenantId: string | null; userId: string | null }): Promise<LoginState> {
    login = null;
    if (grant.refreshToken === null) return { state: "failed", code: "no-refresh-token" };
    // A sign-in must prove tenant and person: without an id token naming both, nothing is stored.
    if (grant.tenantId === null || !sameTenant(grant.tenantId) || grant.userId === null) return { state: "wrong-account" };
    const owns = await ownsMailbox({ accessToken: grant.accessToken, mailbox: feeder.mailbox, fetch: deps.fetch });
    if (!owns.ok) return { state: "failed", code: owns.kind === "unreachable" ? owns.code : owns.kind };
    if (!owns.own) {
      deps.log.warn("graph-delegated-wrong-account", { feeder: feeder.id });
      return { state: "wrong-account" };
    }
    const written = await deps.vault.write({ ...binding, user_id: grant.userId, refresh_token: grant.refreshToken, obtained_at: deps.now().toISOString() });
    if (!written.ok) return { state: "failed", code: written.code };
    loginFailure = null;
    notBeforeMs = 0;
    // A fresh client forgets the access token of the old sign-in.
    client = graphClient({ tokens: accessToken, fetch: deps.fetch, now: deps.now });
    deps.log.info("graph-delegated-signed-in", { feeder: feeder.id });
    return { state: "done", mailbox: feeder.mailbox };
  }

  const loginApi: DelegatedLogin = {
    async start() {
      const code = await startDeviceCode({ tenantId: feeder.tenant_id, clientId: feeder.client_id, chats: feeder.chats, fetch: deps.fetch });
      if (!code.ok) return { ok: false, code: code.kind === "unreachable" ? code.code : code.kind };
      const nowMs = deps.now().getTime();
      login = { id: randomUUID(), deviceCode: code.deviceCode, expiresAtMs: nowMs + code.expiresInS * 1000, intervalS: code.intervalS, nextPollMs: nowMs + code.intervalS * 1000 };
      return {
        ok: true,
        started: { login_id: login.id, user_code: code.userCode, verification_uri: code.verificationUri, mailbox: feeder.mailbox, expires_at: new Date(login.expiresAtMs).toISOString(), interval_s: code.intervalS },
      };
    },

    async poll(loginId) {
      const current = login;
      if (current?.id !== loginId) return { state: "unknown-login" };
      const nowMs = deps.now().getTime();
      if (nowMs >= current.expiresAtMs) {
        login = null;
        return { state: "expired" };
      }
      // RFC 8628 §3.5: never faster than the interval, whatever the caller does.
      if (nowMs < current.nextPollMs) return { state: "pending", interval_s: current.intervalS };
      const answer = await pollDeviceCode({ tenantId: feeder.tenant_id, clientId: feeder.client_id, deviceCode: current.deviceCode, fetch: deps.fetch });
      if (answer.ok) return finishLogin(answer);
      switch (answer.kind) {
        case "pending":
          current.nextPollMs = nowMs + current.intervalS * 1000;
          return { state: "pending", interval_s: current.intervalS };
        case "slow-down":
          current.intervalS += 5;
          current.nextPollMs = nowMs + current.intervalS * 1000;
          return { state: "pending", interval_s: current.intervalS };
        case "declined":
        case "expired":
          login = null;
          return { state: answer.kind };
        case "login":
          login = null;
          return { state: "failed", code: answer.code };
        default:
          current.nextPollMs = nowMs + current.intervalS * 1000;
          return answer.kind === "unreachable" || answer.kind === "rate-limited" ? { state: "pending", interval_s: current.intervalS } : { state: "failed", code: answer.kind };
      }
    },
  };

  let running: Promise<void> | null = null;

  return {
    owner,
    feederId: feeder.id,
    login: loginApi,

    tick() {
      running ??= pass().finally(() => {
        running = null;
      });
      return running;
    },

    status(): MemoryRunnerStatus {
      return {
        owner,
        kind: "graph-delegated",
        scopes: [feeder.scope],
        last_success_at: cursorOf(deps.ops, owner, STREAM.success),
        failing: loginFailure ?? runFailure,
        items: countItems(deps.ops, owner),
        pending: pendingAttachments.size,
        counters: counters.snapshot(),
      };
    },
  };
}
