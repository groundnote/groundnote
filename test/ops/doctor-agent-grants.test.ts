import { describe, expect, it } from "vitest";
import { checkAgentGrants, checkMcpReleaseGrants, GRANTS_UNKNOWN_SHAPE, type AgentGrantFacts } from "../../src/ops/doctor/grant-checks.js";
import type { GrantOut } from "../../src/ops/schemas.js";

const NOW = new Date("2026-11-05T12:00:00.000Z");
const DAY = 24 * 60 * 60 * 1000;
const at = (days: number): string => new Date(NOW.getTime() + days * DAY).toISOString();
const HASH_PREFIX = "0123456789ab";

function agent(id: string, change: Partial<GrantOut> = {}): GrantOut {
  return {
    id,
    kind: "agent",
    auth: "access-agent",
    identity: "runner.access",
    fingerprint: null,
    scopes: ["acme"],
    rights: ["read"],
    label: "night runner",
    active: true,
    created_at: at(-10),
    disabled_at: null,
    expires_at: at(30),
    expired: false,
    ...change,
  };
}

const bearer = (id: string, change: Partial<GrantOut> = {}): GrantOut => agent(id, { auth: "agent-bearer", identity: null, fingerprint: `sha256:${HASH_PREFIX}`, ...change });

const facts = (grants: GrantOut[] | null, authMode: AgentGrantFacts["authMode"] = "cloudflare-access"): AgentGrantFacts => ({ host: true, authMode, now: NOW, grants });

describe("doctor agent-grants (architecture.md §5.4, D433)", () => {
  it("ok when no active agent grant expires soon; a person, a service and a disabled agent do not count", () => {
    const service: GrantOut = { ...agent("service:1"), kind: "service", auth: "access-service", expires_at: null };
    const disabled = agent("agent:3", { active: false, disabled_at: at(-1), expires_at: at(1) });
    expect(checkAgentGrants(facts([agent("agent:1"), agent("agent:2", { expires_at: at(7.01) }), service, disabled]))).toEqual({
      id: "agent-grants",
      status: "ok",
      message: "2 active agent grants, none expires within 7 days",
      remedy: null,
    });
    expect(checkAgentGrants(facts([service]))).toMatchObject({ status: "ok", message: "no active agent grant" });
  });

  it("warns for an active agent grant that expires within 7 days and names grants add and grants disable", () => {
    const finding = checkAgentGrants(facts([agent("agent:4", { expires_at: at(7) }), agent("agent:5")]));
    expect(finding.status).toBe("warn");
    expect(finding.message).toBe(`expires within 7 days: agent:4 at ${at(7)}`);
    expect(finding.remedy).toContain("groundnote grants add --kind agent");
    expect(finding.remedy).toContain("groundnote grants disable agent:4");
    expect(finding.remedy).not.toContain("agent:5");
  });

  it("warns for an expired agent grant that is still active, by the service's own expired flag, and says to disable it", () => {
    const finding = checkAgentGrants(facts([agent("agent:6", { expires_at: at(-1), expired: true }), agent("agent:7", { expires_at: "not an instant", expired: true })]));
    expect(finding.status).toBe("warn");
    expect(finding.message).toBe("expired and still active, /mcp refuses them: agent:6, agent:7");
    expect(finding.remedy).toMatch(/^groundnote grants disable agent:6; groundnote grants disable agent:7; /);
  });

  it("warns for an active agent-bearer grant in cloudflare-access mode, naming id and fingerprint, never hash, label or common name", () => {
    const finding = checkAgentGrants(facts([bearer("agent:8"), agent("agent:9")]));
    expect(finding.status).toBe("warn");
    expect(finding.message).toBe(`agent-bearer grants in cloudflare-access mode, which reads no gna_ bearer (a mode switch or a restore): agent:8 (sha256:${HASH_PREFIX})`);
    expect(finding.remedy).toContain("groundnote grants disable agent:8");
    expect(finding.remedy).toContain("--access-common-name");
    expect(`${finding.message} ${finding.remedy ?? ""}`).not.toMatch(/night runner|runner\.access|agent:9/);
  });

  it("finds no bearer problem in dev-token mode", () => {
    expect(checkAgentGrants(facts([bearer("agent:8")], "dev-token"))).toMatchObject({ status: "ok", message: "1 active agent grant, none expires within 7 days" });
  });

  it("warns, never a silent ok, for an agent-bearer grant when an older service reports no auth mode", () => {
    const finding = checkAgentGrants(facts([bearer("agent:8"), agent("agent:9")], null));
    expect(finding.status).toBe("warn");
    expect(finding.message).toBe(`agent-bearer grants while the service reports no auth mode (an older version), so doctor cannot tell whether /mcp reads them: agent:8 (sha256:${HASH_PREFIX})`);
    expect(finding.remedy).toContain("groundnote grants disable agent:8");
    expect(finding.remedy).toContain("see version");
    expect(`${finding.message} ${finding.remedy ?? ""}`).not.toMatch(/night runner|runner\.access|agent:9/);
    expect(checkAgentGrants(facts([agent("agent:9")], null))).toMatchObject({ status: "ok", message: "1 active agent grant, none expires within 7 days" });
  });

  it("names every problem in one line, and shows an id or fingerprint of another shape as unexpected value", () => {
    const finding = checkAgentGrants(facts([bearer("agent:1\u001b[2J", { fingerprint: "sha256:zz", expires_at: at(2) })]));
    expect(finding.status).toBe("warn");
    expect(finding.message).toBe(`expires within 7 days: unexpected value at ${at(2)}; agent-bearer grants in cloudflare-access mode, which reads no gna_ bearer (a mode switch or a restore): unexpected value`);
    expect(finding.remedy).toContain("groundnote grants disable <id from grants list>");
    expect(finding.remedy).not.toContain("\u001b");
  });

  it("draws the 7-day line at the millisecond: exactly 7 days warns, 7 days and 1 ms is ok", () => {
    const edge = new Date(NOW.getTime() + 7 * DAY).toISOString();
    const past = new Date(NOW.getTime() + 7 * DAY + 1).toISOString();
    expect(checkAgentGrants(facts([agent("agent:4", { expires_at: edge })]))).toMatchObject({ status: "warn", message: `expires within 7 days: agent:4 at ${edge}` });
    expect(checkAgentGrants(facts([agent("agent:4", { expires_at: past })]))).toEqual({
      id: "agent-grants",
      status: "ok",
      message: "1 active agent grant, none expires within 7 days",
      remedy: null,
    });
  });

  it("names an expiring or expired grant without its label, common name or e-mail", () => {
    const grants = [
      agent("agent:4", { expires_at: at(1), identity: "0123456789abcdef0123456789abcdef.access" }),
      agent("agent:6", { expires_at: at(-1), expired: true, identity: "runner@example.org", label: "support bot" }),
    ];
    const finding = checkAgentGrants(facts(grants, "dev-token"));
    expect(finding.status).toBe("warn");
    expect(`${finding.message} ${finding.remedy ?? ""}`).not.toMatch(/night runner|support bot|0123456789abcdef0123456789abcdef|runner@example\.org/);
  });

  it("shows an id or fingerprint with a line break or another control character as unexpected value", () => {
    const finding = checkAgentGrants(facts([bearer("agent:1\n", { fingerprint: `sha256:${HASH_PREFIX}\n` }), bearer("agent:2\r", { fingerprint: `sha256:${HASH_PREFIX}\u0007` })]));
    expect(finding.message).toBe("agent-bearer grants in cloudflare-access mode, which reads no gna_ bearer (a mode switch or a restore): unexpected value, unexpected value");
    for (const c of ["\n", "\r", "\u0007"]) expect(`${finding.message} ${finding.remedy ?? ""}`).not.toContain(c);
  });

  it("skips without a host or without an answer from the service", () => {
    expect(checkAgentGrants({ ...facts([]), host: false })).toMatchObject({ status: "skip", message: "no Groundnote host here" });
    expect(checkAgentGrants(facts(null))).toMatchObject({ status: "skip", message: "the service did not answer (see ops-socket)" });
  });

  it("warns with its own code for a grant list it cannot read, not as a service that did not answer", () => {
    expect(checkAgentGrants({ ...facts([]), grants: GRANTS_UNKNOWN_SHAPE })).toEqual({
      id: "agent-grants",
      status: "warn",
      message: "the service answered GET /ops/grants in a form this CLI does not read (grant-answer-unknown)",
      remedy: "run the CLI of the service's version (see version)",
    });
  });
});

describe("doctor sealed-release-mcp (architecture.md §16.15 5e)", () => {
  const person = (id: string, change: Partial<GrantOut> = {}): GrantOut => ({ ...agent(id), kind: "person", auth: "email", identity: "anna@example.org", expires_at: null, rights: ["read", "sealed-release"], ...change });

  it("ok while no active grant holds the right; sealed-release alone and a disabled grant do not count", () => {
    const disabled = person("person:3", { active: false, disabled_at: at(-1), rights: ["sealed-release", "sealed-release-mcp"] });
    expect(checkMcpReleaseGrants({ host: true, grants: [person("person:1"), agent("agent:1"), disabled] })).toEqual({
      id: "sealed-release-mcp",
      status: "ok",
      message: "no active grant may release sealed values through MCP",
      remedy: null,
    });
  });

  it("warns and names each active grant that holds it, by id only, never its e-mail or label", () => {
    const finding = checkMcpReleaseGrants({ host: true, grants: [person("person:1"), person("person:2", { rights: ["sealed-release", "sealed-release-mcp"] }), person("person:7\u001b[2J", { rights: ["sealed-release-mcp"] })] });
    expect(finding.status).toBe("warn");
    expect(finding.message).toBe("may release sealed values to caller through MCP, into the context of their MCP client: person:2, unexpected value");
    expect(finding.remedy).toContain("groundnote grants disable <id>");
    const said = `${finding.message} ${finding.remedy ?? ""}`;
    expect(said).not.toMatch(/anna@example\.org|night runner/);
    expect(said).not.toContain("\u001b");
  });

  it("skips without a host or an answer, and warns for an answer it cannot read", () => {
    expect(checkMcpReleaseGrants({ host: false, grants: null }).status).toBe("skip");
    expect(checkMcpReleaseGrants({ host: true, grants: null }).status).toBe("skip");
    expect(checkMcpReleaseGrants({ host: true, grants: GRANTS_UNKNOWN_SHAPE }).status).toBe("warn");
  });
});
