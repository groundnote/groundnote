import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { SealedConfig } from "../../src/config/sealed.js";
import { DEFAULT_ENTITY_TYPES, GraphConfig } from "../../src/graph/config.js";
import { createEntity } from "../../src/graph/entities.js";
import { encryptToRecipients } from "../../src/keys/age.js";
import { commitSeal, prepareSeal } from "../../src/sealed/store.js";
import { accessApp, AUD, PUBLIC_URL, type AppFixture } from "../http/fixture.js";
import { NOW } from "../support/db.js";
import { chainKeys, pinEpoch, strictSet, type ChainKeys } from "../support/sealed-chain.js";

// `/approval/structure` with the listing under `sealed-subject` (architecture.md §16.13 3c). Names and value invented.

const ANNA = "anna@example.org";
const VALUE = "ERFUNDEN-4711-WERT";
const SEALED = { scopes: { acme: { tier: "strict" } }, kinds: { "tax-id": { form: "value" } } };

let keys: ChainKeys;
beforeAll(async () => {
  keys = await chainKeys();
});

const fixtures: AppFixture[] = [];
afterEach(() => {
  for (const f of fixtures.splice(0)) f.close();
});

/** A scope with one pending person an assistant created and a sealed value of it; `sealed` sets the config block. */
async function setup(sealed: boolean): Promise<{ page: () => Promise<string>; overview: () => Promise<string>; person: string }> {
  const f = await accessApp(["acme"], sealed ? { config: { sealed: SEALED } } : {});
  fixtures.push(f);
  const agent = f.person("agent@example.org", ["acme"], ["read", "propose"]);
  f.person(ANNA, ["acme"], ["read", "decide"]);
  const db = f.stores.scopes.open("acme");
  const deps = {
    db, scope: "acme", allowedScopes: new Set(["acme"]), graph: GraphConfig.parse({ entity_types: [...DEFAULT_ENTITY_TYPES] }), zone: "Europe/Berlin",
    publicUrl: PUBLIC_URL, now: NOW, actor: { grantId: agent.id, channel: "mcp" as const, canRead: true },
  };
  const person = createEntity(deps, { type: "person", name: "Erika Beispiel", parent_id: null }).entity.id;
  await pinEpoch(db, keys, strictSet(keys, 1));
  const ctx = { scope: "acme", scopeTier: "strict" as const, config: SealedConfig.parse(SEALED) };
  const prepared = await prepareSeal(db, ctx, { kind: "tax-id", subject: { type: "entity", ref: `entity/${person}` }, content: { form: "value", value: VALUE }, origin: "person", createdBy: "person:1" }, { encrypt: encryptToRecipients });
  if (!prepared.ok) throw new Error(prepared.code);
  const committed = commitSeal(db, ctx, prepared.prepared, NOW);
  if (!committed.ok) throw new Error(committed.code);
  const jwt = await f.sign({ email: ANNA }, { aud: AUD.approval });
  const get = async (path: string): Promise<string> => (await f.app.request(path, { headers: { "cf-access-jwt-assertion": jwt } })).text();
  return { person, page: () => get("/approval/structure?scope=acme"), overview: () => get("/approval") };
}

describe("/approval/structure with sealed subjects", () => {
  it("lists the subject with its forms, shows no value and preselects it in no bulk form", async () => {
    const { page, person } = await setup(true);
    const text = await page();
    expect(text).toContain("Names of sealed subjects");
    expect(text).toContain(`id="sealed-${person}"`);
    expect(text).toContain("groundnote:sealed/acme/s0001@1");
    expect(text).toContain("Confirm this name");
    expect(text).toContain(`<a class="pill-caution" href="#sealed-${person}">Confirm its name above first</a>`);
    expect(text, "D9: the server would refuse it, so the box is disabled").toContain(`value="entity/${person}@1" disabled>`);
    expect(text).toContain(`<a href="#sealed-${person}">Its name waits above, under Names of sealed subjects</a>`);
    expect(text).toContain("1 name of a sealed subject waits for your confirmation.");
    expect(text).not.toContain(VALUE);
  });

  it("counts the waiting name on the overview and links to it (D6)", async () => {
    const { overview } = await setup(true);
    expect(await overview()).toContain('<a href="/approval/structure?scope=acme#sealed-h">1 name of a sealed subject waits for your confirmation.</a>');
  });

  it("is off without the sealed block: no listing, and the bulk form preselects as before", async () => {
    const { page, overview, person } = await setup(false);
    const text = await page();
    expect(text).not.toContain("Names of sealed subjects");
    expect(text).not.toContain("groundnote:sealed/");
    expect(text).toContain(`value="entity/${person}@1" checked`);
    expect(await overview()).not.toContain("sealed subject");
  });
});
