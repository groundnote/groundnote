import { describe, expect, it } from "vitest";
import { MailId, MSG_ID_MAX } from "../../src/domain/schemas.js";

const mail = (id: string): string => `mail:<${id}>`;

describe("MailId (RFC 5322 msg-id, threat model R2)", () => {
  it.each([
    "abc@example.org",
    "CAF=x+y_z.1-2@mail.gmail.com",
    "a!#$%&'*/=?^`{|}~@[127.0.0.1]",
    "no-at-sign",
  ])("accepts printable ASCII %s", (id) => {
    expect(MailId.safeParse(mail(id)).success).toBe(true);
  });

  it.each([
    ["right-to-left override", "a‮b@example.org"],
    ["left-to-right isolate", "a⁦b@example.org"],
    ["zero-width space", "a​b@example.org"],
    ["zero-width joiner", "a‍b@example.org"],
    ["byte order mark", "﻿a@example.org"],
    ["NUL", "a\u0000b@example.org"],
    ["DEL", "a\u007Fb@example.org"],
    ["newline", "a\nb@example.org"],
    ["space", "a b@example.org"],
    ["non-ASCII letter", "müller@example.org"],
    ["nested angle bracket", "a<b@example.org"],
    ["closing angle bracket", "a>b@example.org"],
    ["empty", ""],
  ])("refuses %s", (_name, id) => {
    expect(MailId.safeParse(mail(id)).success).toBe(false);
  });

  it("refuses ids without the prefix or brackets", () => {
    expect(MailId.safeParse("abc@example.org").success).toBe(false);
    expect(MailId.safeParse("mail:abc@example.org").success).toBe(false);
    expect(MailId.safeParse("jamie:<abc@example.org>").success).toBe(false);
  });

  it(`allows a msg-id of at most ${String(MSG_ID_MAX)} characters including brackets`, () => {
    const fits = "a".repeat(MSG_ID_MAX - 2);
    expect(MailId.safeParse(mail(fits)).success).toBe(true);
    expect(MailId.safeParse(mail(`${fits}a`)).success).toBe(false);
  });
});
