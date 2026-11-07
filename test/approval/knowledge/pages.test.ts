import { afterEach, describe, expect, it } from "vitest";
import type { KnowledgePage, OpenItems, Timeline } from "../../../src/contracts/output.js";
import { NOW } from "../../support/db.js";
import { tombstone } from "../../support/redaction.js";
import { expectSecurePage, logged, loggedSearch, SAMPLE, viewSetup, type ViewSetup } from "./support.js";

const setups: ViewSetup[] = [];
afterEach(() => {
  for (const s of setups.splice(0)) s.f.close();
});

async function setup(options: Parameters<typeof viewSetup>[0] = {}): Promise<ViewSetup> {
  const s = await viewSetup(options);
  setups.push(s);
  return s;
}

const LINE = SAMPLE.page().sections.facts.items[0];
if (LINE === undefined) throw new Error("the fixture page has a fact");

function withPage(s: ViewSetup, change: (page: KnowledgePage) => KnowledgePage = (page) => page): void {
  s.port.putPage("acme", change(SAMPLE.page()));
}

describe("knowledge page", () => {
  it("shows every statement with date, source, origin and a ref that leads to its entry", async () => {
    const s = await setup();
    withPage(s);
    const page = await s.page("/approval/knowledge/entities/acme-e0001");
    expect(page).toContain(`<h1 class="path" lang="">Acme GmbH</h1>`);
    expect(page).toContain(`<p class="said path" lang="">${LINE.statement}</p>`);
    expect(page).toContain(`<a href="/approval/rules/acme-0001">rule/acme-0001@1</a>`);
    expect(page).toContain("Confirmed by a person");
    expect(page).toContain("From a mail on");
    expect(page).toContain("3 sources.");
    expect(page).toContain(`<time datetime="${LINE.said_at}">`);
    expect(logged(s.db, "read_knowledge")).toEqual([{ outcome: 200, refs: expect.arrayContaining([LINE.ref]) as string[] }]);
  });

  it("says what it cannot vouch for: partial coverage, channels not connected, live state elsewhere", async () => {
    const s = await setup();
    withPage(s);
    const page = await s.page("/approval/knowledge/entities/acme-e0001");
    expect(page).toContain("Partly on record");
    expect(page).toContain("Groundnote cannot see Gmail here.");
    expect(page).toContain(`<a href="https://example.org/clickup/task-1" rel="noopener noreferrer">ClickUp</a>`);
    expect(page).toContain("Stand im Fremdsystem abrufen.");
  });

  it("marks the summary as a model's and names the refs of every sentence", async () => {
    const s = await setup();
    withPage(s);
    const page = await s.page("/approval/knowledge/entities/acme-e0001");
    expect(page).toContain("Written by a model.");
    expect(page).toMatch(/Bernd schuldet die Preisliste\. <span class="meta"><a href="\/approval\/rules\/acme-0001">rule\/acme-0001@1<\/a>/);
  });

  it("names the empty sections in one line instead of showing empty headings", async () => {
    const s = await setup();
    withPage(s, (page) => ({ ...page, sections: { ...page.sections, notes: { items: [], total: 0, truncated: false } } }));
    const page = await s.page("/approval/knowledge/entities/acme-e0001");
    expect(page).toMatch(/Nothing on record for: [^<]*Notes/);
    expect(page).not.toContain("<h2>Notes</h2>");
  });

  it("says when a section shows only part of what there is", async () => {
    const s = await setup();
    withPage(s, (page) => ({ ...page, sections: { ...page.sections, facts: { items: [LINE], total: 41, truncated: true } } }));
    expect(await s.page("/approval/knowledge/entities/acme-e0001")).toContain("Showing 1 of 41.");
  });

  it("says nothing is on record at coverage none", async () => {
    const s = await setup();
    withPage(s, (page) => ({ ...page, coverage: "none" }));
    expect(await s.page("/approval/knowledge/entities/acme-e0001")).toContain("Nothing on record</span> Groundnote holds nothing on this.");
  });

  it("points a merged entity at the one it lives on as", async () => {
    const s = await setup();
    withPage(s, (page) => ({ ...page, merged_into: "entity/acme-e0002" }));
    expect(await s.page("/approval/knowledge/entities/acme-e0001")).toContain(`<a href="/approval/knowledge/entities/acme-e0002" lang="">Bernd Beispiel</a>`);
  });

  it("answers 404 as a page when there is no page, and logs the miss", async () => {
    const s = await setup();
    const response = await s.get("/approval/knowledge/entities/acme-e0009");
    expect(response.status).toBe(404);
    expectSecurePage(response);
    expect(logged(s.db, "read_knowledge")).toEqual([{ outcome: 404, refs: ["entity/acme-e0009"] }]);
  });

  it("refuses an invalid id and an unknown query parameter", async () => {
    const s = await setup();
    expect((await s.get("/approval/knowledge/entities/not-an-id")).status).toBe(400);
    withPage(s);
    expect((await s.get("/approval/knowledge/entities/acme-e0001?limit=5")).status).toBe(400);
  });
});

describe("foreign text", () => {
  it("is escaped and loses invisible characters; a link that is no http(s) stays text", async () => {
    const s = await setup();
    const hostile = { ...LINE, statement: "<script>alert(1)</script>‮gnp.exe" };
    withPage(s, (page) => ({
      ...page,
      path: [{ ref: page.entity, name: "<img src=x onerror=alert(1)>" }],
      sections: { ...page.sections, facts: { items: [hostile], total: 1, truncated: false } },
      live: [{ entity: page.entity, system: "clickup", hint: { url: "javascript:alert(1)", mcp: null }, note: "Stand dort abrufen." }],
    }));
    const page = await s.page("/approval/knowledge/entities/acme-e0001");
    expect(page).not.toContain("<script>alert(1)");
    expect(page).not.toContain("<img src=x");
    expect(page).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(page).not.toContain("‮");
    expect(page).not.toContain("javascript:");
  });
});

describe("access", () => {
  it("refuses a person without a grant on the scope of the entity", async () => {
    const s = await setup({ scopes: ["beta"] });
    withPage(s);
    const response = await s.get("/approval/knowledge/entities/acme-e0001");
    expect(response.status).toBe(403);
    expectSecurePage(response);
    for (const path of ["/approval/knowledge/open?scope=acme", "/approval/knowledge/gaps?scope=acme", "/approval/knowledge?scope=acme", "/approval/knowledge/entities/acme-e0001/timeline"]) {
      expect((await s.get(path)).status, path).toBe(403);
    }
  });

  it("asks a visitor without a session to sign in", async () => {
    const s = await setup();
    const response = await s.f.app.request("/approval/knowledge?scope=acme");
    expect(response.status).toBe(401);
  });
});

describe("gap report access", () => {
  it("asks for decide: it shows the search terms of others", async () => {
    const s = await setup({ rights: ["read"] });
    const response = await s.get("/approval/knowledge/gaps?scope=acme");
    expect(response.status).toBe(403);
    expectSecurePage(response);
    expect(s.port.opens).toHaveLength(0);
  });

  it("asks read as well: rights do not include one another, and the page shows open commitments", async () => {
    const s = await setup({ rights: ["decide"] });
    expect((await s.get("/approval/knowledge/gaps?scope=acme")).status).toBe(403);
    expect(s.port.opens).toHaveLength(0);
    expect(logged(s.db, "read_gaps")).toEqual([]);
  });
});

describe("finding an entity", () => {
  it("lists the entities by name, each leading to its page", async () => {
    const s = await setup();
    const page = await s.page("/approval/knowledge?scope=acme&q=Bernd");
    expect(page).toContain(`<a href="/approval/knowledge/entities/acme-e0002" lang="">Bernd Beispiel</a>`);
    expect(page).toContain(`href="/approval/knowledge/open?scope=acme"`);
    expect(page).toContain(`href="/approval/knowledge/gaps?scope=acme"`);
    expect(logged(s.db, "resolve_entity")).toEqual([{ outcome: 200, refs: ["entity/acme-e0002"] }]);
  });

  it("says so when nothing goes by the name, and shows only the form without a query", async () => {
    const s = await setup();
    expect(await s.page("/approval/knowledge?scope=acme&q=Niemand")).toContain("Nothing in this scope goes by that name.");
    expect(await s.page("/approval/knowledge?scope=acme")).not.toContain("Nothing in this scope");
    expect(await s.page("/approval/knowledge?scope=acme&q=")).not.toContain("Nothing in this scope");
  });

  it("bounds the query after normalization, as entity_resolve does", async () => {
    const s = await setup();
    expect((await s.get(`/approval/knowledge?scope=acme&q=${encodeURIComponent("\uFDFA".repeat(20))}`)).status).toBe(400);
  });
});

describe("timeline", () => {
  it("lists sources and dated entries with their precision", async () => {
    const s = await setup();
    const page = await s.page("/approval/knowledge/entities/acme-e0001/timeline");
    expect(page).toContain("Timeline of <span lang=\"\">Acme GmbH</span>");
    expect(page).toContain(`<time datetime="2026-03">March 2026</time>`);
    expect(page).toContain(`Mail: <span lang="">Preisliste</span>`);
    expect(page).toContain(`<p class="meta">Version 1</p>`);
    expect(page).toMatch(/Commitment\. From a mail/);
    expect(page).toContain("(month only)");
    expect(logged(s.db, "read_timeline")[0]?.refs).toEqual(expect.arrayContaining(["entity/acme-e0001", "rule/acme-0001@1", "source/mail:<m1@example.org>"]) as string[]);
  });

  it("passes the period on, takes empty date fields as unset and refuses from after to", async () => {
    const s = await setup();
    await s.page("/approval/knowledge/entities/acme-e0001/timeline?from=2026-03-01&to=2026-03-31");
    await s.page("/approval/knowledge/entities/acme-e0001/timeline?from=&to=");
    expect(s.port.timelines).toEqual([
      { entity: "acme-e0001", from: "2026-03-01", to: "2026-03-31" },
      { entity: "acme-e0001" },
    ]);
    expect((await s.get("/approval/knowledge/entities/acme-e0001/timeline?from=2026-04-01&to=2026-03-01")).status).toBe(400);
    expect((await s.get("/approval/knowledge/entities/acme-e0001/timeline?from=gestern")).status).toBe(400);
  });

  it("answers 404 for an entity not on record or redacted, as the knowledge page does", async () => {
    const s = await setup();
    expect((await s.get("/approval/knowledge/entities/acme-e0009/timeline")).status).toBe(404);
    tombstone(s.db, "entity/acme-e0002");
    expect((await s.get("/approval/knowledge/entities/acme-e0002/timeline")).status).toBe(404);
    expect(s.port.timelines).toEqual([]);
    // Both rows share the fixed clock, so their order is not part of the claim.
    expect(logged(s.db, "read_timeline")).toEqual(
      expect.arrayContaining([
        { outcome: 404, refs: ["entity/acme-e0009"] },
        { outcome: 404, refs: ["entity/acme-e0002"] },
      ]) as unknown[],
    );
    expect(logged(s.db, "read_timeline")).toHaveLength(2);
  });

  it("says when the list goes on and when the period holds nothing", async () => {
    const empty: Timeline = { ...SAMPLE.timeline(), items: [], truncated: false };
    const s = await setup({ timeline: empty });
    expect(await s.page("/approval/knowledge/entities/acme-e0001/timeline")).toContain("Nothing dated in this period.");
    const more = await setup({ timeline: { ...SAMPLE.timeline(), truncated: true } });
    expect(await more.page("/approval/knowledge/entities/acme-e0001/timeline")).toContain("there is more");
  });
});

describe("what is open", () => {
  it("shows overdue commitments first, with debtor, due date and hand-off", async () => {
    const s = await setup();
    const page = await s.page("/approval/knowledge/open?scope=acme");
    expect(page).toContain(`<p><span class="pill-caution">Overdue</span> <a href="/approval/knowledge/entities/acme-e0002"`);
    const overdue = page.indexOf("Overdue");
    const undated = page.indexOf("No due date");
    expect(overdue).toBeGreaterThan(0);
    expect(undated).toBeGreaterThan(overdue);
    expect(page).toContain(`<a href="/approval/knowledge/entities/acme-e0002" lang="">Bernd Beispiel</a> to <a href="/approval/knowledge/entities/acme-e0001" lang="">Acme GmbH</a>`);
    expect(page).toContain("Handed off to ClickUp");
    expect(page).toContain("Waiting for a decision");
    const items = SAMPLE.open();
    const shownRefs = [
      ...items.commitments.items.map((item) => item.line.ref),
      ...items.questions.items.map((item) => item.line.ref),
      ...items.rechecks.items.map((line) => line.ref),
      ...items.proposals.items.map((item) => item.line.ref),
    ];
    expect(logged(s.db, "read_open")).toEqual([{ outcome: 200, refs: shownRefs }]);
  });

  it("filters by an entity of the scope and refuses one of another scope", async () => {
    const s = await setup({ scopes: ["acme", "beta"] });
    const page = await s.page("/approval/knowledge/open?scope=acme&entity=acme-e0001");
    expect(page).toContain("What is open here");
    expect(s.port.opens).toEqual([{ scope: "acme", entity: "acme-e0001" }]);
    expect(logged(s.db, "read_open")[0]?.refs[0]).toBe("entity/acme-e0001");
    expect((await s.get("/approval/knowledge/open?scope=acme&entity=beta-e0001")).status).toBe(400);
    expect((await s.get("/approval/knowledge/open?scope=acme&person=beta-e0001")).status).toBe(400);
    expect(s.port.opens).toHaveLength(1);
  });

  it("names a redacted entity without its name or a link", async () => {
    const s = await setup();
    tombstone(s.db, "entity/acme-e0002");
    const page = await s.page("/approval/knowledge/open?scope=acme");
    expect(page).not.toContain("Bernd Beispiel");
    expect(page).not.toContain("/approval/knowledge/entities/acme-e0002");
    expect(page).toContain("an entity no longer on record");
  });

  it("names an entity not on record without a link", async () => {
    const items: OpenItems = SAMPLE.open();
    const first = items.commitments.items[0];
    if (first === undefined) throw new Error("fixture has a commitment");
    const s = await setup({ open: { ...items, commitments: { ...items.commitments, items: [{ ...first, debtor: "entity/acme-e0099" }] } } });
    expect(await s.page("/approval/knowledge/open?scope=acme")).toContain("an entity no longer on record");
  });
});

describe("gap report", () => {
  it("groups searches that found nothing by their terms, in any order", async () => {
    const s = await setup({ rights: ["read", "decide"] });
    const at = (hours: number): string => new Date(NOW.getTime() - hours * 3_600_000).toISOString();
    loggedSearch(s.db, { id: "s1", at: at(1), terms: ["preis", "liste"] });
    loggedSearch(s.db, { id: "s2", at: at(2), terms: ["liste", "preis"] });
    loggedSearch(s.db, { id: "s3", at: at(3), terms: ["lieferzeit"] });
    loggedSearch(s.db, { id: "found", at: at(1), terms: ["rabatt"], refs: ["rule/acme-0001"] });
    loggedSearch(s.db, { id: "proactive", at: at(1), terms: ["hinweis"], channel: "proactive" });
    loggedSearch(s.db, { id: "across", at: at(1), terms: ["quer"], cross_scope: 1 });
    loggedSearch(s.db, { id: "scrubbed", at: at(1), terms: [] });
    loggedSearch(s.db, { id: "old", at: at(24 * 40), terms: ["alt"] });
    loggedSearch(s.db, { id: "mail", at: at(1), terms: ["gehalt"], purpose: "message" });
    loggedSearch(s.db, { id: "before", at: at(1), terms: ["unbekannt"], purpose: null });
    const page = await s.page("/approval/knowledge/gaps?scope=acme");
    expect(page).toContain(`<p class="path" lang="">liste preis</p><p class="meta">Searched 2 times, last on`);
    expect(page).toContain(`<p class="path" lang="">lieferzeit</p><p class="meta">Searched once, last on`);
    for (const absent of ["rabatt", "hinweis", "quer", "alt", "gehalt", "unbekannt"]) expect(page).not.toContain(`lang="">${absent}</p>`);
    expect(page.indexOf("liste preis")).toBeLessThan(page.indexOf("lieferzeit"));
    const wide = await s.page("/approval/knowledge/gaps?scope=acme&days=90");
    expect(wide).toContain(`lang="">alt</p>`);
  });

  it("names unconnected channels, red measures, pauses and commitments without a due date", async () => {
    const s = await setup({ rights: ["read", "decide"] });
    s.quality.block("acme", "commitment", "capture_recall_commitments");
    const page = await s.page("/approval/knowledge/gaps?scope=acme");
    expect(page).toContain("Groundnote cannot see Gmail for this scope.");
    expect(page).toContain(`<li>Commitments captured from sources<p class="meta">capture_recall_commitments</p></li>`);
    expect(page).toContain("Adoption without a person is paused.");
    expect(page).toContain("Every lookup in this period found something.");
    expect(page).toMatch(/Commitments without a due date<\/h2><ul class="list"><li>/);
    expect(s.port.opens).toEqual([{ scope: "acme", limit: 200 }]);
    expect(logged(s.db, "read_gaps")).toEqual([{ outcome: 200, refs: ["rule/acme-0001@1"] }]);
  });

  it("counts the api channel, leaves out refused searches and empty terms, and caps at 50 groups", async () => {
    const s = await setup({ rights: ["read", "decide"] });
    const at = new Date(NOW.getTime() - 3_600_000).toISOString();
    loggedSearch(s.db, { id: "api", at, terms: ["angebot"], channel: "api" });
    loggedSearch(s.db, { id: "refused", at, terms: ["verweigert"], outcome: 403 });
    loggedSearch(s.db, { id: "blank", at, terms: [""] });
    for (let i = 0; i < 51; i += 1) loggedSearch(s.db, { id: `g${String(i)}`, at, terms: [`wort${String(i).padStart(2, "0")}`] });
    const page = await s.page("/approval/knowledge/gaps?scope=acme");
    expect(page).toContain(`lang="">angebot</p>`);
    expect(page).not.toContain("verweigert");
    expect(page).toContain("Showing 50 of 52.");
    expect(page.match(/Searched once/g)).toHaveLength(50);
  });

  it("says when only part of the open commitments was checked for a due date", async () => {
    const items = SAMPLE.open();
    const s = await setup({ rights: ["read", "decide"], open: { ...items, commitments: { ...items.commitments, truncated: true } } });
    expect(await s.page("/approval/knowledge/gaps?scope=acme")).toContain("Only part of the open commitments was checked.");
  });

  it("is green when nothing is missing, and refuses a window beyond 90 days", async () => {
    const items = SAMPLE.open();
    const s = await setup({ rights: ["read", "decide"], open: { ...items, not_connected: [], commitments: { items: [], total: 0, truncated: false } } });
    const page = await s.page("/approval/knowledge/gaps?scope=acme&days=7");
    expect(page).toContain("Every channel is connected.");
    expect(page).toContain("Every measure of the last run is on target.");
    expect(page).toContain("<strong>7 days</strong>");
    expect((await s.get("/approval/knowledge/gaps?scope=acme&days=91")).status).toBe(400);
  });
});
