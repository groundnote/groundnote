import { z } from "zod";

/**
 * Domains that never identify an organisation (docs/memory.md §4, stage 2). The list lives in code
 * and `memory.identity.freemail_domains` only adds to it, so a config cannot switch one off.
 */
export const FREEMAIL_DOMAINS = [
  "aol.com",
  "fastmail.com",
  "freenet.de",
  "gmail.com",
  "gmx.at",
  "gmx.ch",
  "gmx.de",
  "gmx.net",
  "googlemail.com",
  "hey.com",
  "hotmail.com",
  "hotmail.de",
  "icloud.com",
  "live.com",
  "live.de",
  "mail.de",
  "mailbox.org",
  "me.com",
  "msn.com",
  "outlook.com",
  "outlook.de",
  "posteo.de",
  "proton.me",
  "protonmail.com",
  "t-online.de",
  "web.de",
  "yahoo.com",
  "yahoo.de",
] as const;

/** Local parts that name a mailbox, not a person: such an address identifies only the organisation. */
export const ROLE_LOCAL_PARTS = [
  "admin",
  "billing",
  "buchhaltung",
  "contact",
  "hello",
  "hallo",
  "info",
  "kontakt",
  "mail",
  "no-reply",
  "noreply",
  "office",
  "rechnung",
  "sales",
  "service",
  "support",
  "team",
  "vertrieb",
] as const;

const Hostname = z.string().regex(/^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/);
const LocalPart = z.string().regex(/^[a-z0-9._-]{1,64}$/);

/** Key `memory.identity`. */
export const IdentityConfig = z
  .object({
    freemail_domains: z.array(Hostname).max(200).default([]).meta({
      description: "Domains added to the built-in freemail list; an address there never identifies an organisation.",
    }),
    role_local_parts: z.array(LocalPart).max(200).default([]).meta({
      description: "Local parts added to the built-in role list (`info`, `support` …); such an address identifies only the organisation.",
    }),
  })
  .strict();
export type IdentityConfig = z.infer<typeof IdentityConfig>;

export function isFreemailDomain(config: IdentityConfig, domain: string): boolean {
  const lower = domain.toLowerCase();
  return (FREEMAIL_DOMAINS as readonly string[]).includes(lower) || config.freemail_domains.includes(lower);
}

export function isRoleAddress(config: IdentityConfig, address: string): boolean {
  const local = address.toLowerCase().split("@")[0] ?? "";
  return (ROLE_LOCAL_PARTS as readonly string[]).includes(local) || config.role_local_parts.includes(local);
}
