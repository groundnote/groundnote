import type { RedactionTable } from "../../db/redaction-columns.js";
import type { DerivedTarget, RedactionTargets } from "../ports.js";

export class FakeRedactionTargets implements RedactionTargets {
  constructor(
    private readonly registered: readonly RedactionTable[] = [],
    private readonly rebuilt: readonly DerivedTarget[] = [],
  ) {}

  tables(): readonly RedactionTable[] {
    return this.registered;
  }

  derived(): readonly DerivedTarget[] {
    return this.rebuilt;
  }
}
