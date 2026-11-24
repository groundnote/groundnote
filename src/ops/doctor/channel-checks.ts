import type { SealedConfig } from "../../config/sealed.js";
import type { KeyholderList } from "../cli-keyholder.js";
import type { Finding } from "../schemas.js";
import { fail, NO_HOST, ok, skip, warn } from "./checks.js";
import { shownCode } from "./service-checks.js";

/**
 * The key-holder channel in doctor (architecture.md §16.14 4d-1, D439): `sealed-channel` (the listener and its TLS key),
 * `sealed-holder-same-machine` and `sealed-holder-duplicate` (warnings only, F3), all from `GET /ops/keyholders`, which
 * carries what the service saw of every holder since it started.
 */

/** `keyholder list` as doctor got it: the answer, the code of a refusal, or null when the service was not asked. */
export type ChannelListFetch = { ok: true; list: KeyholderList } | { ok: false; code: string } | null;

export interface ChannelFacts {
  host: boolean;
  /** groundnote.json as far as these checks read it; undefined when it is unreadable. */
  config: { sealed?: SealedConfig | undefined } | undefined;
  list: ChannelListFetch;
}

const INIT = "run `groundnote keyholder channel init` on the host as the service user, then restart the service";

const CLOSED_REMEDY: Readonly<Record<string, string>> = {
  "sealed-channel-tls-missing": INIT,
  "sealed-channel-tls-unreadable": "give `<GROUNDNOTE_KEY_DIR>/channel` mode 0700 and `tls.key`, `tls.crt` mode 0600, owned by the service user, or write a new pair with `groundnote keyholder channel init --force` and give every holder the new pin; then restart the service",
  "sealed-channel-tls-expired": "write a new pair with `groundnote keyholder channel init --force`, give every holder the new pin, then restart the service",
};

function channelFinding(facts: ChannelFacts, list: KeyholderList): Finding {
  const status = list.channel;
  if (status.state === "open") return ok("sealed-channel", `listening on ${status.listen}; TLS key SPKI SHA-256 ${status.spki_sha256}, certificate valid to ${status.not_after}`);
  if (status.state === "closed") {
    return fail("sealed-channel", `the key-holder channel is closed: ${shownCode(status.code)}`, CLOSED_REMEDY[status.code] ?? "see the service log (keyholder-channel-closed)");
  }
  if (facts.config?.sealed?.channel !== undefined) return fail("sealed-channel", "groundnote.json sets sealed.channel but the service runs without it", "restart the service with this groundnote.json");
  return skip("sealed-channel", "no sealed.channel in groundnote.json");
}

function sameMachineFinding(list: KeyholderList): Finding {
  const seen = list.holders.filter((holder) => (holder.channel?.same_machine ?? null) !== null);
  if (seen.length === 0) return ok("sealed-holder-same-machine", "no key holder looks like it runs on the host's machine (a VM, a bridge or Docker's gateway can hide it)");
  const names = seen.map((holder) => `${holder.id} (${holder.channel?.same_machine ?? ""})`).join(", ");
  return warn("sealed-holder-same-machine", `key holder on the host's machine: ${names}`, "run the always-on holder on a machine of its own (architecture.md §16.8); behind Docker's port publishing the peer address may be the gateway, which says nothing");
}

function duplicateFinding(list: KeyholderList): Finding {
  const seen = list.holders.filter((holder) => holder.channel?.duplicate === true);
  if (seen.length === 0) return ok("sealed-holder-duplicate", "no key holder id is used by two processes");
  return warn("sealed-holder-duplicate", `two processes alternate as key holder ${seen.map((holder) => holder.id).join(", ")} within 15 minutes`, "stop one of them: each holder id runs once, with one state_dir");
}

/** A holder whose last hello said `verify: off` attests nothing (16.14 4e-2): its `identity` or `age` failed the check. */
function verifyOffFinding(list: KeyholderList): Finding {
  const seen = list.holders.filter((holder) => holder.channel?.verify === "off");
  if (seen.length === 0) return ok("sealed-holder-verify-off", "no key holder runs without verification");
  return fail("sealed-holder-verify-off", `key holder ${seen.map((holder) => holder.id).join(", ")} runs without verification and attests nothing`, "on the holder's machine fix `identity` and `age` of the holder's file (its log names the code, `holder-verify-off`), then restart `keyholder run`");
}

/**
 * The holder's `integrity_gate` as its last hello said it, against `sealed.integrity` of groundnote.json (16.16
 * 4f-1e-2b-2 point 4, decided by the coordinator, 2026-11-17): a holder with the gate and no report stops at its first
 * check (`fail`); a report no holder checks is a hint (`warn`). With the report, a holder seen without its gate in a
 * hello, or no holder seen at all, is a hint too, so `ok` names only gates a hello reported (S1/R5 of the review,
 * decided by the coordinator, 2026-11-17). The holder's word as the host saw it, no proof.
 */
function integrityFinding(facts: ChannelFacts, list: KeyholderList): Finding {
  const report = facts.config?.sealed?.integrity !== undefined;
  const seen = list.holders.filter((holder) => holder.channel !== null);
  const ids = (value: "on" | "off" | null): string => seen.filter((holder) => holder.channel?.integrity === value).map((holder) => holder.id).join(", ");
  if (!report) {
    if (ids("on") === "") return ok("sealed-holder-integrity", "no key holder runs the integrity gate and groundnote.json sets no sealed.integrity");
    return fail("sealed-holder-integrity", `key holder ${ids("on")} runs the integrity gate but groundnote.json has no sealed.integrity, so it stops at its first check`, "set up the reporter and sealed.integrity on the host (guide host-integrity.md), or set integrity_gate to false in the holder's file and restart `keyholder run`");
  }
  const remedy = "set integrity_gate to true in the holder's file and restart `keyholder run` (guide host-integrity.md)";
  if (ids("off") !== "") return warn("sealed-holder-integrity", `groundnote.json sets sealed.integrity but key holder ${ids("off")} runs without the integrity gate`, remedy);
  if (ids(null) !== "") return warn("sealed-holder-integrity", `groundnote.json sets sealed.integrity but key holder ${ids(null)} has not reported its integrity gate in a hello yet`, `wait for its next poll; if it stays, run host and holder of the same release, then ${remedy}`);
  if (seen.length === 0) return warn("sealed-holder-integrity", "groundnote.json sets sealed.integrity but no key holder was seen since the service started", "start `keyholder run` with integrity_gate on the holder's machine (guide host-integrity.md)");
  return ok("sealed-holder-integrity", `every key holder seen (${String(seen.length)}) runs the integrity gate`);
}

/**
 * A holder whose last hello said `release: on` releases values (16.18 4i-6c, w21): the `release` block stands on the
 * always-on holder only for the operator proof and is removed after it (c1 of 4i), so `on` is a warning while it lasts.
 */
function releaseFinding(list: KeyholderList): Finding {
  const seen = list.holders.filter((holder) => holder.channel?.release === "on");
  if (seen.length === 0) return ok("sealed-holder-release", "no key holder runs release");
  return warn("sealed-holder-release", `key holder ${seen.map((holder) => holder.id).join(", ")} runs release and hands values to its sinks`, "after the proof remove the release block from the holder's file and restart `keyholder run` (guide holder-release.md)");
}

/**
 * Releases into an `endpoint` sink without the holder's delivery report on the host after an hour (issue #411): a report
 * still in the holder's spool (the host answers 5xx or 401, the holder does not run), one the holder dropped (refused,
 * older than 7 days, beyond 256 spooled, a broken line) or an endpoint that failed. Each has its holder event; this is
 * the host's own view, so no lost report goes unnoticed.
 */
function unreportedFinding(list: KeyholderList): Finding {
  const seen = list.holders.filter((holder) => holder.unreported.count > 0);
  // The same scopes for every holder: the host reads each scope once per answer (R6 of the #413 review).
  const unreadable = list.holders[0]?.unreported.unreadable ?? [];
  if (seen.length === 0 && unreadable.length === 0) return ok("sealed-holder-release-unreported", "every release into an endpoint of the last 30 days has its delivery report, or is younger than an hour");
  const named = seen.map((holder) => `${holder.id}: ${String(holder.unreported.count)} (${holder.unreported.releases.join(", ")}${holder.unreported.count > holder.unreported.releases.length ? ", …" : ""})`).join("; ");
  const parts = [
    ...(named === "" ? [] : [`releases into an endpoint without a delivery report for more than an hour, by key holder: ${named}`]),
    ...(unreadable.length === 0 ? [] : [`scopes not readable, their delivery reports unknown: ${unreadable.map((item) => `${item.scope} (${shownCode(item.reason)})`).join(", ")}`]),
  ];
  const remedies = [
    ...(named === "" ? [] : ["read the holder's events: sealed-endpoint-failed (the value did not arrive), sealed-release-unreported or sealed-release-report-refused (the report was dropped, with its reason); none of them means the report is still in the holder's spool/reports.jsonl, so check that `keyholder run` runs and the host answers its channel (guide holder-release.md)"]),
    ...(unreadable.length === 0 ? [] : ["`groundnote status` names the lock reason; remove the cause or restore the scope (docs/backup.md); a scope not created yet has no releases"]),
  ];
  return warn("sealed-holder-release-unreported", parts.join("; "), remedies.join("; "));
}

/**
 * A second open long poll of a holder that passed the channel check is refused busy and counted apart (#417, D462): one
 * holder runs one poll at a time, so no window causes it, only a second process or a holder file used twice. A rare one
 * is a poll the holder gave up while the host still held it; from this many within 24 hours doctor warns.
 */
export const BUSY_SECOND_POLL_WARN = 3;

/**
 * From this many window refusals within 24 hours, in hours without a re-seal request of the holder, doctor warns (#417,
 * D462, architecture.md §16.18 "The holder's one place"). Measured (`test/holder/busy-rate.timed.test.ts`): a poll start
 * that meets a round in flight costs 1.03 busy answers, poll and round requests together. At rest a holder starts a poll
 * about every `REQUEST_WAIT_CEILING_S` (30 s, 2880 a day, one more after each release) and a round of about 42 ms every
 * minute, so a poll start meets a round with a chance of 42 ms / 60 s: about 2880 × 1.03 × 0.0007 = 2 a day. 100 a day
 * is a round of about 2 s, some 50 times the measured one, the margin for a WAN and a slow host; more than that is busy
 * the window does not explain at rest.
 */
export const BUSY_WINDOW_WARN = 100;

/**
 * The holder sends its requests one at a time beside its long poll, whose window meets about one request per poll start
 * that falls into a round or a re-seal (D462, taken as it is for 0.1.0). Hours with a re-seal request of the holder are
 * left out: a re-seal meets the window at nearly every poll start. A warning means two processes run as one holder, a
 * sender behind the holder's own address names it (one elsewhere is not counted, #424), a slow channel, or the holder's
 * requests no longer go one at a time.
 */
function busyFinding(list: KeyholderList): Finding {
  const counted = list.holders.flatMap((holder) => (holder.channel === null ? [] : [{ id: holder.id, busy: holder.channel.busy }]));
  const polls = counted.filter((holder) => holder.busy.second_poll >= BUSY_SECOND_POLL_WARN);
  const windows = counted.filter((holder) => holder.busy.window >= BUSY_WINDOW_WARN);
  if (polls.length === 0 && windows.length === 0) {
    return ok("sealed-holder-busy", `no key holder had ${String(BUSY_SECOND_POLL_WARN)} second polls or ${String(BUSY_WINDOW_WARN)} busy refusals outside a re-seal within 24 hours`);
  }
  const parts = [
    ...(polls.length === 0 ? [] : [`a second long poll of key holder ${polls.map((holder) => `${holder.id} (${String(holder.busy.second_poll)})`).join(", ")} was refused busy ${String(BUSY_SECOND_POLL_WARN)} times or more within 24 hours: probably a second process or a second machine with the same holder file`]),
    ...(windows.length === 0 ? [] : [`the channel refused key holder ${windows.map((holder) => `${holder.id} (${String(holder.busy.window)})`).join(", ")} with 503 keyholder-busy ${String(BUSY_WINDOW_WARN)} times or more within 24 hours outside a re-seal, more than its long poll causes at rest`]),
  ];
  const remedies = [
    ...(polls.length === 0 ? [] : ["check sealed-holder-duplicate and the peer in `groundnote keyholder list`, and stop every second `keyholder run` with that holder file"]),
    ...(windows.length === 0 ? [] : ["check sealed-holder-duplicate and `groundnote keyholder list` (count, peer, last contact per holder); run host and holder of the same release; on the holder's machine its log names failed rounds (holder-channel)"]),
  ];
  return warn("sealed-holder-busy", parts.join("; "), remedies.join("; "));
}

export function checkKeyholderChannel(facts: ChannelFacts): Finding[] {
  const ids = ["sealed-channel", "sealed-holder-same-machine", "sealed-holder-duplicate", "sealed-holder-verify-off", "sealed-holder-integrity", "sealed-holder-release", "sealed-holder-release-unreported", "sealed-holder-busy"] as const;
  if (!facts.host) return ids.map((id) => skip(id, NO_HOST));
  if (facts.config?.sealed === undefined) return ids.map((id) => skip(id, facts.config === undefined ? "groundnote.json unreadable (see config-file)" : "no sealed block in groundnote.json"));
  if (facts.list === null) return ids.map((id) => skip(id, "the service did not answer (see ops-socket)"));
  if (!facts.list.ok) {
    const code = shownCode(facts.list.code);
    return ids.map((id) => warn(id, `the service gave no key holder list: ${code}`, "see `groundnote keyholder list`"));
  }
  return [channelFinding(facts, facts.list.list), sameMachineFinding(facts.list.list), duplicateFinding(facts.list.list), verifyOffFinding(facts.list.list), integrityFinding(facts, facts.list.list), releaseFinding(facts.list.list), unreportedFinding(facts.list.list), busyFinding(facts.list.list)];
}
