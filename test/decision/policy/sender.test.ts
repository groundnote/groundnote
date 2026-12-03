import { describe, expect, it } from "vitest";
import { classifySender, type SenderConfig, type SenderFacts } from "../../../src/decision/policy/sender.js";

const CONFIG: SenderConfig = { internal_senders: ["example.org", "chef@partner.example"], authserv_ids: ["mx.example.org"], internalParticipants: [] };
const TRUSTED_PASS = "mx.example.org; spf=pass smtp.mailfrom=example.org; dkim=pass header.d=example.org; dmarc=pass (p=reject) header.from=example.org";

function mail(from: string, headers: readonly string[], feeder = "service:1"): SenderFacts {
  return { kind: "mail", feeder, auth: { from, authenticationResults: headers } };
}

describe("classifySender: internal", () => {
  it("is internal for a listed domain with a trusted dmarc=pass for the From domain", () => {
    expect(classifySender(mail("einkauf@example.org", [TRUSTED_PASS]), CONFIG)).toEqual({ sender: "internal", basis: "sender-internal" });
  });

  it("is internal for a listed address, with the authserv-id version, case and comments ignored", () => {
    const header = "MX.Example.ORG 1 (our relay); dmarc=pass (p=none dis=none) header.from=\"partner.example\"";
    expect(classifySender(mail("chef@partner.example", [header]), CONFIG)).toEqual({ sender: "internal", basis: "sender-internal" });
  });

  it("skips untrusted headers above the first trusted one", () => {
    const foreign = "relay.example.net; dmarc=fail header.from=example.org";
    expect(classifySender(mail("einkauf@example.org", [foreign, TRUSTED_PASS]), CONFIG).sender).toBe("internal");
  });
});

describe("classifySender: forged internal sender", () => {
  it.each([
    ["listed From without auth", { kind: "mail", feeder: "service:1", auth: null } satisfies SenderFacts, "sender-no-auth"],
    ["dmarc=fail", mail("einkauf@example.org", ["mx.example.org; dmarc=fail header.from=example.org"]), "sender-dmarc-fail"],
    ["dmarc=none", mail("einkauf@example.org", ["mx.example.org; dmarc=none header.from=example.org"]), "sender-dmarc-none"],
    ["dmarc=temperror", mail("einkauf@example.org", ["mx.example.org; dmarc=temperror header.from=example.org"]), "sender-dmarc-temperror"],
    ["dmarc=permerror", mail("einkauf@example.org", ["mx.example.org; dmarc=permerror header.from=example.org"]), "sender-dmarc-permerror"],
    ["no dmarc result", mail("einkauf@example.org", ["mx.example.org; spf=pass smtp.mailfrom=example.org"]), "sender-dmarc-missing"],
    ["no result at all", mail("einkauf@example.org", ["mx.example.org; none"]), "sender-dmarc-missing"],
    ["dmarc=pass from an untrusted authserv-id", mail("einkauf@example.org", ["evil.example.net; dmarc=pass header.from=example.org"]), "sender-authserv-untrusted"],
    ["a trusted-looking subdomain authserv-id", mail("einkauf@example.org", ["mx.example.org.evil.example; dmarc=pass header.from=example.org"]), "sender-authserv-untrusted"],
    [
      "a forged trusted header below the real top one",
      mail("einkauf@example.org", ["mx.example.org; dmarc=fail header.from=example.org", TRUSTED_PASS]),
      "sender-dmarc-fail",
    ],
    ["header.from of another domain", mail("einkauf@example.org", ["mx.example.org; dmarc=pass header.from=evil.example"]), "sender-header-from-mismatch"],
    ["dmarc=pass without header.from", mail("einkauf@example.org", ["mx.example.org; dmarc=pass"]), "sender-header-from-mismatch"],
    ["header.from of a subdomain", mail("einkauf@example.org", ["mx.example.org; dmarc=pass header.from=mail.example.org"]), "sender-header-from-mismatch"],
    ["a person-grant feeder: a mediated mail (D494)", mail("einkauf@example.org", [TRUSTED_PASS], "person:1"), "sender-mediated"],
    ["an owner of no known kind: mediated, fail closed (D494)", mail("einkauf@example.org", [TRUSTED_PASS], "agent:1"), "sender-mediated"],
    ["a connector's mail", mail("einkauf@example.org", [TRUSTED_PASS], "connector:notion-one"), "sender-feeder-not-service"],
    ["a From that is not listed", mail("einkauf@evil.example", ["mx.example.org; dmarc=pass header.from=evil.example"]), "sender-not-listed"],
    ["a subdomain of a listed domain", mail("a@mail.example.org", ["mx.example.org; dmarc=pass header.from=mail.example.org"]), "sender-not-listed"],
    ["another address of a domain listed only by address", mail("other@partner.example", ["mx.example.org; dmarc=pass header.from=partner.example"]), "sender-not-listed"],
    ["an unbalanced comment", mail("einkauf@example.org", ["mx.example.org (open; dmarc=pass header.from=example.org"]), "sender-unparsable"],
    ["an unterminated quote", mail("einkauf@example.org", ['mx.example.org; dmarc=pass header.from="example.org']), "sender-unparsable"],
    ["a resinfo without a result", mail("einkauf@example.org", ["mx.example.org; dmarc header.from=example.org"]), "sender-unparsable"],
    ["an unknown dmarc result", mail("einkauf@example.org", ["mx.example.org; dmarc=bestguesspass header.from=example.org"]), "sender-unparsable"],
    ["no resinfo after the authserv-id", mail("einkauf@example.org", ["mx.example.org"]), "sender-unparsable"],
    ["an unparsable header above the trusted one", mail("einkauf@example.org", ["; dmarc=pass", TRUSTED_PASS]), "sender-unparsable"],
  ])("is external with %s", (_name, facts, basis) => {
    expect(classifySender(facts, CONFIG)).toEqual({ sender: "external", basis });
  });

  describe("without Unicode case folding (KELVIN SIGN U+212A lowercases to k)", () => {
    const config: SenderConfig = { internal_senders: ["kexample.org"], authserv_ids: ["mk.example.org"], internalParticipants: [] };
    const pass = "mk.example.org; dmarc=pass header.from=kexample.org";

    it("is internal for the ASCII spelling", () => {
      expect("\u212A".toLowerCase()).toBe("k");
      expect(classifySender(mail("a@kexample.org", [pass]), config).sender).toBe("internal");
    });

    it.each([
      ["a Kelvin-sign authserv-id", mail("a@kexample.org", ["m\u212A.example.org; dmarc=pass header.from=kexample.org"])],
      ["a Kelvin-sign header.from", mail("a@kexample.org", ["mk.example.org; dmarc=pass header.from=\u212Aexample.org"])],
      ["a Kelvin-sign From", mail("a@\u212Aexample.org", [pass])],
    ])("is external with %s", (_name, facts) => {
      expect(classifySender(facts, config)).toEqual({ sender: "external", basis: "sender-unparsable" });
    });

    it("is external with a non-ASCII config entry", () => {
      expect(classifySender(mail("a@kexample.org", [pass]), { ...config, authserv_ids: ["m\u212A.example.org"] })).toEqual({
        sender: "external",
        basis: "sender-unparsable",
      });
      expect(classifySender(mail("a@kexample.org", [pass]), { ...config, internal_senders: ["\u212Aexample.org"] })).toEqual({
        sender: "external",
        basis: "sender-unparsable",
      });
    });
  });

  it("is external without an approval block or without trusted authserv-ids", () => {
    expect(classifySender(mail("einkauf@example.org", [TRUSTED_PASS]), undefined)).toEqual({ sender: "external", basis: "sender-not-listed" });
    expect(classifySender(mail("einkauf@example.org", [TRUSTED_PASS]), { ...CONFIG, authserv_ids: [] })).toEqual({
      sender: "external",
      basis: "sender-authserv-untrusted",
    });
  });
});

describe("classifySender: jamie and manual", () => {
  it("is external for every jamie source, also from a service feeder (D75)", () => {
    expect(classifySender({ kind: "jamie", feeder: "service:1", speakers: ["Bob"], participants: [{ name: "Bob", address: "bob@example.org" }] }, CONFIG)).toEqual({ sender: "external", basis: "sender-jamie" });
  });

  it("is none for manual (D76)", () => {
    expect(classifySender({ kind: "manual", feeder: "person:1" }, CONFIG)).toEqual({ sender: "none", basis: "sender-manual" });
  });
});
