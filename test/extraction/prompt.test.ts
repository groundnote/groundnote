import { describe, expect, it } from "vitest";
import { ContextPack } from "../../src/contracts/extraction.js";
import { DETAILS_GUIDE } from "../../src/extraction/api-form.js";
import { renderPrompt } from "../../src/extraction/prompt.js";
import { validFixture } from "../fixtures/contracts/index.js";

/*
 * Practice test 3 (Q13): facts about a system or a topic named the speaker as `subject`, because the prompt said
 * what an entity field may hold, not what it stands for. These pin the instruction; the model's behaviour is
 * measured on the practice copy.
 */

describe("entity fields name what the statement is about (D385)", () => {
  it("tells the model in the frame that a subject is the topic and a speaker is no subject for saying it", () => {
    const { system } = renderPrompt(validFixture("extraction/context-pack", "first-version", ContextPack));
    expect(system).toMatch(/subject field \(fact\.subject, resolution\.subjects, trait\.person\) names who or what the statement is about/);
    expect(system).toMatch(/never the speaker only because they said it/);
    expect(system).toMatch(/declare it in new_entities/);
  });

  it("says the same per field in the details guide the API schema carries", () => {
    expect(DETAILS_GUIDE).toMatch(/"subject": the entity the fact is about/);
    expect(DETAILS_GUIDE).toMatch(/"debtor": entity who promised/);
  });
});
