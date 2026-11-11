import type { Db } from "../db/connection.js";
import { tombstoneOf } from "../domain/redacted.js";
import { confirmedName } from "../graph/confirmed-name.js";
import { entityRef } from "../graph/ids.js";
import { adoptedVersions, aliasesOf, loadEntity, pendingVersions } from "../graph/read.js";
import type { Logger } from "../log.js";
import { listedUnderSealedSubject, nameGivenBy, nameUnconfirmed, sealedEntriesOf, subjectEntities, versionsOfEntity } from "../sealed/subjects.js";
import { hasUnusualCharacter } from "../text/skeleton.js";

/*
 * The listing under `sealed-subject` on `/approval/structure` (architecture.md §16.4, §16.13 3c), computed on read from
 * the subject rows, `entity_version` and `review`. It names sealed entries by kind and ref, never a value: nothing here
 * reads `sealed_blob`.
 */

export interface ListedSubject {
  id: string;
  /** The current version: what the `confirm` and `revert` forms name as their target. */
  version: number;
  type: string;
  name: string;
  aliases: string[];
  confirmed: { name: string; aliases: string[] } | null;
  /** The distinct current labels of the entity's sealed versions. */
  labels: string[];
  /** Who gave the current name and when (`changed_by`, `changed_at`). */
  givenBy: { changedBy: string; changedAt: string } | undefined;
  entries: { kind: string; ref: string }[];
  /** A pending or adopted version a person can take back. */
  revertable: boolean;
  /** The revert archives the entity, since what it takes back is the create (as on the other items). */
  revertArchives: boolean;
  unusualCharacters: boolean;
}

/** `held`: the pending entities bulk would refuse with `name-unconfirmed`, which §9 never preselects. */
export type SealedListing = { readable: true; subjects: ListedSubject[]; held: ReadonlySet<string> } | { readable: false };

/** Without the `sealed` block, or in a scope outside `sealed.scopes`: nothing is read and nothing is held (C1). */
export const NOTHING_SEALED: SealedListing = { readable: true, subjects: [], held: new Set() };

function listedSubject(db: Db, scope: string, id: string): ListedSubject[] {
  const entity = loadEntity(db, id);
  if (entity === undefined || entity.status === "archived" || tombstoneOf(db, entityRef(id)) !== undefined) return [];
  if (!listedUnderSealedSubject(db, entity)) return [];
  const confirmed = confirmedName(db, id);
  const labels = versionsOfEntity(db, id).flatMap((row) => (row.label === null ? [] : [row.label]));
  const aliases = aliasesOf(entity);
  const pending = pendingVersions(db, id);
  const adopted = adoptedVersions(db, id);
  return [
    {
      id,
      version: entity.version,
      type: entity.type,
      name: entity.name,
      aliases,
      confirmed: confirmed === null ? null : { name: confirmed.name, aliases: confirmed.aliases },
      labels: [...new Set(labels)],
      givenBy: nameGivenBy(db, id),
      entries: sealedEntriesOf(db, scope, id),
      revertable: pending.length > 0 || adopted.length > 0,
      revertArchives: (pending.length > 0 ? pending[0] : adopted.at(-1)) === 1,
      unusualCharacters: [entity.name, ...aliases, ...labels].some((text) => hasUnusualCharacter(text)),
    },
  ];
}

/**
 * The listing and the held pending entities of a scope under `sealed.scopes`. When the read fails, every item waits
 * (fail-closed, §16.13 3c): the page says so and preselects no entity, and bulk and move check again in their own
 * transaction.
 */
export function readSealedListing(db: Db, scope: string, pendingEntities: readonly string[], log: Logger): SealedListing {
  try {
    const subjects = subjectEntities(db).flatMap((id) => listedSubject(db, scope, id));
    const held = pendingEntities.filter((id) => {
      const entity = loadEntity(db, id);
      return entity !== undefined && nameUnconfirmed(db, entity);
    });
    return { readable: true, subjects, held: new Set(held) };
  } catch (error) {
    log.error("sealed-listing-error", { name: error instanceof Error ? error.name : "unknown" });
    return { readable: false };
  }
}
