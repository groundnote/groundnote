import { ApprovalConfig } from "../../../src/config/approval.js";
import type { StandingCallDiscard } from "../../../src/decision/policy/intake.js";
import type { FeederConfig } from "../../../src/config/feeders.js";
import { parseConfig } from "../../../src/config/file.js";
import type { EntryProposal, QualityGatePort, QuoteSupportPort } from "../../../src/contracts/ports.js";
import type { Db } from "../../../src/db/connection.js";
import type { IntakeContext } from "../../../src/decision/policy/intake.js";
import { KindsProposalPort } from "../../../src/domain/kinds/proposal-port.js";
import type { FileProposalLink } from "../../../src/domain/kinds/proposal-links.js";
import type { BuiltWindow, WindowQuery } from "../../../src/domain/kinds/support-window.js";
import { searchSettings } from "../../../src/domain/rules.js";
import { jsonLogger } from "../../../src/log.js";
import { proposalLinks } from "../../../src/memory/runtime.js";
import { closeStores, insert, NOW, openStores, tempDir, type Stores } from "../../support/db.js";
import { validConfig } from "../../support/config.js";

const CONFIG = parseConfig(validConfig());
export const SETTINGS = searchSettings(CONFIG);
const AT = "2026-03-12T09:00:00Z";

/** A scope file with two persons and one organisation, as the contract fixtures name them. */
export function kindsScope(opened: Stores[]): Db {
  return kindsStores(opened).db;
}

/** {@link kindsScope} with its stores, for a test that wires the memory runtime over them. */
export function kindsStores(opened: Stores[]): { stores: Stores; db: Db } {
  const stores = openStores(tempDir());
  opened.push(stores);
  stores.scopes.create("acme");
  const db = stores.scopes.open("acme");
  const entities: [number, string, string][] = [
    [1, "person", "Anna Beispiel"],
    [2, "person", "Bernd Beispiel"],
    [3, "person", "Carla Beispiel"],
    [100, "organisation", "Acme"],
  ];
  for (const [seq, type, name] of entities) {
    const id = `acme-e${String(seq).padStart(4, "0")}`;
    insert(db, "entity", { seq, id, scope: "acme", created_at: AT, created_by: "human" });
    insert(db, "entity_version", {
      id, version: 1, type, name, aliases: "[]", parent_id: null, status: "unconfirmed", valid_from: "2026-03-12", valid_to: null,
      evidence: null, change: "create", channel: "api", changed_by: "person:1", changed_at: AT, reason: "set up",
    });
    insert(db, "entity_closure", { ancestor_id: id, descendant_id: id, depth: 0 });
  }
  return { stores, db };
}

export function closeAll(opened: Stores[]): void {
  for (const s of opened.splice(0)) closeStores(s);
}

export function intakeContext(grant: string, canRead: boolean, approval: ApprovalConfig | undefined, logs: string[] = [], feeders: readonly FeederConfig[] = []): IntakeContext {
  return {
    channel: "mcp",
    grantId: grant,
    rights: canRead ? ["read", "propose"] : ["propose"],
    now: NOW,
    publicUrl: "https://groundnote.example.org",
    search: SETTINGS,
    approval,
    feeders,
    release: undefined, agentEmails: new Set<string>(), log: jsonLogger((line) => logs.push(line), () => NOW),
  };
}

export interface PortOptions {
  db: Db;
  judge: QuoteSupportPort;
  approval?: ApprovalConfig;
  supportOn?: boolean;
  gate?: QualityGatePort;
  window?: (db: Db, query: WindowQuery) => BuiltWindow;
  /** The clock of `settle`, for a retry that comes later than the proposal. */
  settleNow?: () => Date;
  /** Where the log lines of propose and of the link filing go. */
  logs?: string[];
  /** Stands in for the runtime's link filing. */
  links?: FileProposalLink;
  /** The configured feeders, which condition 3 of `operator-self` reads (architecture.md §17.3). */
  feeders?: readonly FeederConfig[];
  /** The standing discard policy's writer at intake and settle (D480, S4), as the runtime hands it in. */
  discard?: StandingCallDiscard;
  /** Where the log lines of `settle` go; without it they are dropped. */
  settleLog?: (line: string) => void;
}

export function kindsPort(options: PortOptions): KindsProposalPort {
  const approval = options.approval ?? ApprovalConfig.parse({ mode: "autonomous", internal_senders: ["example.org"], authserv_ids: ["mx.example.org"] });
  return new KindsProposalPort({
    open: () => options.db,
    context: (proposal: EntryProposal) => ({
      ...intakeContext(proposal.origin.by === "agent" ? proposal.origin.grant : "service:extraction", proposal.origin.by === "extraction" || proposal.origin.can_read, approval, options.logs, options.feeders),
      ...(options.discard === undefined ? {} : { discard: options.discard }),
    }),
    settleContext: () => ({
      ...intakeContext("service:policy", true, approval, [], options.feeders),
      channel: "mcp",
      ...(options.settleNow === undefined ? {} : { now: options.settleNow() }),
      ...(options.discard === undefined ? {} : { discard: options.discard }),
      ...(options.settleLog === undefined ? {} : { log: jsonLogger(options.settleLog, () => NOW) }),
    }),
    extractionGrant: "service:extraction",
    judge: options.judge,
    supportOn: () => options.supportOn ?? true,
    links: options.links ?? proposalLinks({ ...CONFIG, approval }, jsonLogger((line) => options.logs?.push(line), () => NOW)),
    ...(options.gate === undefined ? {} : { gate: options.gate }),
    ...(options.window === undefined ? {} : { window: options.window }),
  });
}
