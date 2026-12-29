import type { Db } from "../db/connection.js";
import { tombstoneOf } from "../domain/redacted.js";
import { entityRef, parseEntityRef } from "../graph/ids.js";
import { uniqueKey } from "../graph/normalize.js";
import { loadEntity, pathNames } from "../graph/read.js";
import { currentResolver } from "../identity/current.js";
import { detectInjectionSignals } from "../security/injection-signals.js";
import { findSecrets } from "../security/secrets.js";
import { COMBINING_MARK, NON_ASCII_DIGIT } from "../text/scan.js";
import { hasLookalikeWord, hasMixedScript } from "../text/skeleton.js";

/*
 * What a front end shows for an entity a statement names (architecture.md §17.6a): its name of today, and its path where
 * the name alone would leave open which one is meant.
 */

export interface EntityName {
  /** The name of today, without a path. */
  name: string;
  /** What is shown: the name, or the path `Top › … › Name` while another entity of the scope bears the same name. */
  label: string;
  shared: boolean;
}

export interface EntityNames {
  /** Undefined where nothing may be shown: the entity, or the version the ref names, is missing or erased, or its name or path is not {@link admissible}. */
  of(ref: string): EntityName | undefined;
  /** How many entities of the scope bear this name, what the eye cannot tell apart counting as the same. */
  bearing(name: string): number;
}

const STEP = "›";
const PATH_SEPARATOR = ` ${STEP} `;
const LETTER_OR_DIGIT = /[\p{L}\p{N}]/u;

/** The doubts that hold a statement back (`HELD_DOUBTS`): letters of two scripts, a mark left on a letter, digits of another script. */
function hidesText(name: string): boolean {
  const composed = name.normalize("NFKC");
  return hasMixedScript(name) || COMBINING_MARK.test(composed) || NON_ASCII_DIGIT.test(composed);
}

/**
 * Whether these names may leave for a front end. An agent sets the name of an entity and no classification of the statement
 * reads it (`proposalTexts`), so it is scanned here, every part and the whole, for what would hold a statement back: a
 * credential, an instruction, letters that imitate others. A name without a letter or digit that `uniqueKey` keeps equals
 * nothing and everything, so it says nothing either. A name holding the path's own separator would read as a path
 * to another entity.
 */
export function admissible(parts: readonly string[]): boolean {
  const texts = [...parts, parts.join(PATH_SEPARATOR)];
  return (
    parts.every((part) => LETTER_OR_DIGIT.test(uniqueKey(part)) && !part.includes(STEP) && !hidesText(part)) &&
    findSecrets(texts).length === 0 &&
    !texts.some((text) => hasLookalikeWord(text) || detectInjectionSignals(text).length > 0)
  );
}

/** Reads the scope's names once, at the first question for one, so a list asks through one reader. */
export function entityNames(db: Db): EntityNames {
  const currentOf = currentResolver(db);
  let bearers: Map<string, Set<string>> | undefined;
  const bearersOf = (name: string): ReadonlySet<string> => {
    bearers ??= readBearers(db, currentOf);
    return bearers.get(uniqueKey(name)) ?? new Set();
  };
  const erased = (ref: string): boolean => tombstoneOf(db, ref) !== undefined;

  return {
    of(ref) {
      const stored = parseEntityRef(ref);
      if (stored === null || !hasVersion(db, stored)) return undefined;
      const current = currentOf(entityRef(stored.id));
      const id = parseEntityRef(current)?.id;
      if (id === undefined || erased(entityRef(stored.id)) || erased(current)) return undefined;
      const name = loadEntity(db, id)?.name;
      if (name === undefined) return undefined;
      const others = [...bearersOf(name)].filter((other) => other !== current);
      if (others.length === 0) return admissible([name]) ? { name, label: name, shared: false } : undefined;
      const path = pathNames(db, id);
      const label = path.join(PATH_SEPARATOR);
      // Two siblings of different types may share a name: then not even the path says which one is meant.
      const told = others.every((other) => pathNames(db, parseEntityRef(other)?.id ?? "").join(PATH_SEPARATOR) !== label);
      const whole = ancestorsKept(db, id);
      return told && whole && admissible(path) ? { name, label, shared: true } : undefined;
    },
    bearing: (name) => bearersOf(name).size,
  };
}

/** The version of a ref is a free number: one the entity never had may as well be an account. */
function hasVersion(db: Db, { id, version }: { id: string; version: number | null }): boolean {
  return version === null || db.prepare("SELECT 1 FROM entity_version WHERE id = ? AND version = ?").get(id, version) !== undefined;
}

function ancestorsKept(db: Db, id: string): boolean {
  return db.prepare("SELECT 1 FROM entity_closure c JOIN redaction x ON x.target = 'entity/' || c.ancestor_id WHERE c.descendant_id = ? LIMIT 1").get(id) === undefined;
}

/** `uniqueKey` of every name → the entities bearing it, a merged one as what it stands for now. */
function readBearers(db: Db, currentOf: (ref: string) => string): Map<string, Set<string>> {
  const rows = db.prepare("SELECT id, name FROM entity_current k WHERE NOT EXISTS (SELECT 1 FROM redaction x WHERE x.target = 'entity/' || k.id)").all() as { id: string; name: string }[];
  const bearers = new Map<string, Set<string>>();
  for (const { id, name } of rows) {
    const key = uniqueKey(name);
    const known = bearers.get(key) ?? new Set<string>();
    bearers.set(key, known.add(currentOf(entityRef(id))));
  }
  return bearers;
}
