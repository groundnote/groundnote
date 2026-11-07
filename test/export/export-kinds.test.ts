import { afterEach, describe, expect, it } from "vitest";
import { ApprovalConfig } from "../../src/config/approval.js";
import { intake } from "../../src/decision/policy/intake.js";
import { ProposalRequest } from "../../src/domain/proposal-schemas.js";
import { SourceRequest } from "../../src/domain/source-schemas.js";
import { storeSource } from "../../src/domain/sources.js";
import { buildExport } from "../../src/export/export.js";
import { mailRequest } from "../domain/sources-fixtures.js";
import { NOW, type Stores } from "../support/db.js";
import { closeAll, intakeContext, kindsScope } from "../memory/kinds/fixture.js";

const opened: Stores[] = [];
afterEach(() => {
  closeAll(opened);
});

describe("export of the new kinds (docs/memory.md §3)", () => {
  it("writes details and reading into the rule file and history, as JSON values", () => {
    const db = kindsScope(opened);
    const quote = "Bernd schickt die Preisliste bis Freitag an den Einkauf.";
    const stored = storeSource(db, SourceRequest.parse(mailRequest({ text: quote, attachments: [] })), { feeder: "service:1", now: NOW });
    if (!stored.ok) throw new Error(stored.conflict);
    const reading = { context: "Absprache zur Preisliste mit dem Einkauf | ](x)", questions: [{ lang: "de", text: "Wer schickt die Preisliste?" }, { lang: "en", text: "Who sends the price list?" }], applies_when: null };
    const result = intake(
      db,
      ProposalRequest.parse({
        scope: "acme", kind: "commitment", statement: "Bernd schickt die Preisliste bis Freitag.", source: { kind: "mail", id: "mail:<abc@example.org>", quote, link: null },
        said_at: "2026-03-12T09:00:00Z", speaker: null, relations: [], keywords: [], valid_from: "2026-03-12", supersedes: null,
        details: { debtor: "entity/acme-e0002", creditor: null, due: "2026-03-13", due_basis: "derived" }, reading,
      }),
      intakeContext("service:1", true, ApprovalConfig.parse({ mode: "manual" })),
    );
    if (!result.ok) throw new Error(result.refusal);
    const files = buildExport(db, { zone: "Europe/Berlin", now: NOW }).files;
    const rule = files.find((f) => f.name === "acme-0001.md")?.content.toString("utf8") ?? "";
    expect(rule).toContain('details: {"debtor":"entity/acme-e0002","creditor":null,"due":"2026-03-13","due_basis":"derived","state":"open","handoff":null}');
    expect(rule).toContain('reading: {"context":{"value":"Absprache zur Preisliste mit dem Einkauf | ](x)"');
    const history = files.find((f) => f.name === "history.jsonl")?.content.toString("utf8") ?? "";
    expect(history).toContain('\\"due_basis\\":\\"derived\\"');
    expect(files.map((f) => f.name)).not.toContain("proposal_wait");
  });
});
