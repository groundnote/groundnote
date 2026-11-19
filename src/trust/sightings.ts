import type { Db } from "../db/connection.js";
import { currentVersionMatching } from "../domain/sources.js";
import type { SourceRequest } from "../domain/source-schemas.js";

/** The folder of a sighting (architecture.md §17.3): Graph `sentitems`, Gmail `SENT` without `DRAFT`, IMAP `role: "sent"`. */
export type SightingFolder = "sent" | "received";

/**
 * How the provider proved a `sent` sighting (architecture.md §17.9 S2, V7a): Graph asked of the folder itself
 * (`graph-folder`) or listed by the delta of that folder for the signed-in owner (`graph-delta`), Gmail's profile names
 * the configured mailbox (`gmail-account`), the IMAP folder carries `\Sent` (`imap-special-use`).
 */
export type SightingProof = "graph-folder" | "graph-delta" | "gmail-account" | "imap-special-use";

/**
 * In which form the feeder read the text of a `sent` mail (architecture.md §17.3, condition 5; V7b security review,
 * blocker 2): a `text/plain` part (`plain`), Graph's body as text (`graph-text`), or HTML flattened to one line
 * (`html`), where no reply marker starts a line any more, so its own text cannot be told from a quote.
 */
export type SightingTextForm = "plain" | "graph-text" | "html";

/** Where a feeder found a mail: one of the mailboxes it reads, and the kind of folder; `sent` only with its proof and text form. */
export type Sighting = { mailbox: string; folder: "received" } | { mailbox: string; folder: "sent"; proof: SightingProof; textForm: SightingTextForm };

/**
 * Records that `feeder` found the stored mail in `folder` of `mailbox` (architecture.md §17.3, E-008 V6): the signal of
 * the ground `operator-self`, a fact of the operator's own account, never a header. The single writer of
 * `source_sighting`, called only from the feeder store path (`src/feeders/ingest.ts`) inside the store's transaction, on
 * every store, a repeat included, and only for the feeder that owns the source. A sighting names the source version that holds exactly what the feeder found, and
 * nothing is recorded when no version does: a copy under the same Message-ID with other content (a forged mail that was
 * stored first) never takes the folder of the real one, and a later version with other content is not sighted by an
 * earlier sighting. The first sighting of each version, feeder, mailbox and folder is kept.
 */
export function recordSighting(db: Db, input: { request: SourceRequest; feeder: string; sighting: Sighting; at: Date }): boolean {
  if (input.request.source.kind !== "mail") return false;
  // Only the feeder that owns the source sights it: a repeat on another grant's lane is no fact of this feeder's folder.
  const owner = db.prepare("SELECT feeder FROM source WHERE id = ?").pluck().get(input.request.source.id) as string | undefined;
  if (owner !== input.feeder) return false;
  const version = currentVersionMatching(db, input.request);
  if (version === null) return false;
  const inserted = db
    .prepare(
      `INSERT INTO source_sighting (source_id, source_version, feeder, mailbox, folder, first_seen_at, proof, text_form) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (source_id, source_version, feeder, mailbox, folder) DO NOTHING`,
    )
    .run(
      input.request.source.id,
      version,
      input.feeder,
      input.sighting.mailbox,
      input.sighting.folder,
      input.at.toISOString(),
      input.sighting.folder === "sent" ? input.sighting.proof : null,
      input.sighting.folder === "sent" ? input.sighting.textForm : null,
    );
  return inserted.changes > 0;
}
