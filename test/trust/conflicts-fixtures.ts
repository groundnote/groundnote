import type { Db } from "../../src/db/connection.js";
import { addRule, searchScopes } from "../search/support.js";

/* Large scopes for the conflicts of V2 S1, shared by conflicts.test.ts and conflicts.timed.test.ts. Test data is invented. */

const subjectOf = (i: number): string => `entity/acme-e${String(i % 500).padStart(4, "0")}`;

/** 5000 confirmed facts on 500 subjects and ten keys, 2000 open proposals each on one of their subject and key, every third with the confirmed value. */
export function largeScope(): Db {
  const { acme } = searchScopes();
  acme.transaction(() => {
    for (let i = 0; i < 5000; i++) {
      addRule(acme, { status: "confirmed", kind: "fact", details: { subject: subjectOf(i), key: `k${String(Math.floor(i / 500))}`, value: "1" } });
    }
    for (let i = 0; i < 2000; i++) {
      addRule(acme, { status: "proposed", kind: "fact", details: { subject: subjectOf(i), key: `k${String(Math.floor(i / 500))}`, value: i % 3 === 0 ? "1" : String(i) } });
    }
  })();
  return acme;
}

/**
 * A flooded key: one person-confirmed fact and `n` open proposals on the same subject and key, each with a value of its
 * own and none classified, so the default view holds every one. The fact is `acme-0001`.
 */
export function oneKeyScope(n: number): Db {
  const { acme } = searchScopes();
  const details = (value: string) => ({ subject: "entity/acme-e0001", key: "headcount", value });
  acme.transaction(() => {
    addRule(acme, { status: "confirmed", kind: "fact", details: details("0") });
    for (let i = 1; i <= n; i++) addRule(acme, { status: "proposed", kind: "fact", details: details(String(i)) });
  })();
  return acme;
}
