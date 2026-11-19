import type { FetchLike } from "../../../src/feeders/provider-http.js";
import { pdfWithPages } from "../../fixtures/feeders/pdf.js";
import { recording } from "../../support/feeders.js";

/**
 * A Gmail API without a network: answers only the URLs the client builds and throws on any other, so no
 * real service is called (docs/feeders.md §20). Every address is invented under example.org.
 */

export const API = "https://gmail.googleapis.com/gmail/v1/users/me/";
export const TOKEN_URL = "https://oauth2.googleapis.com/token";
export const OWN_RESULT = "mx.google.com; dkim=pass header.i=@example.org header.s=s1; spf=pass smtp.mailfrom=bob@example.org; dmarc=pass (p=REJECT) header.from=example.org";

export interface FakeMessage {
  bytes: Uint8Array;
  labels: string[];
}

type HistoryAnswer = { changes: { added?: { id: string; labels: string[] }; deleted?: string }[]; historyId: string } | { status: number; headers?: Record<string, string>; body?: string };

export class FakeGmail {
  historyId = "1000";
  readonly messages = new Map<string, FakeMessage>();
  /** By `startHistoryId`; an unknown start answers an empty page that stays at that start. */
  readonly histories = new Map<string, HistoryAnswer>();
  /** Every request, as method and URL without the host. */
  readonly calls: string[] = [];
  readonly bodies: string[] = [];
  /** From this (1-based) profile request on, the profile answers 503. */
  profileFailsFrom: number | null = null;
  private profileCalls = 0;

  readonly fetch: FetchLike = (input, init) => {
    const url = new URL(input);
    const method = init.method ?? "GET";
    this.calls.push(`${method} ${url.pathname}${url.search}`);
    if (typeof init.body === "string") this.bodies.push(init.body);
    if (input === TOKEN_URL && method === "POST") return Promise.resolve(json(recording("gmail/token.json")));
    if (!input.startsWith(API)) throw new Error(`unexpected URL ${input}`);
    const path = url.pathname.slice(new URL(API).pathname.length);
    if (path === "profile" && this.profileFailsFrom !== null && ++this.profileCalls >= this.profileFailsFrom) {
      return Promise.resolve(json('{"error":{"code":503,"message":"Backend Error","status":"UNAVAILABLE"}}', 503));
    }
    if (path === "profile") return Promise.resolve(json(JSON.stringify({ ...JSON.parse(recording("gmail/profile.json")), historyId: this.historyId })));
    if (path === "watch" && method === "POST") return Promise.resolve(json(recording("gmail/watch.json")));
    if (path === "history") return Promise.resolve(this.history(url.searchParams.get("startHistoryId") ?? ""));
    if (path === "messages") {
      const label = url.searchParams.get("labelIds") ?? "";
      const ids = [...this.messages.entries()].filter(([, m]) => m.labels.includes(label)).map(([id]) => ({ id, threadId: id }));
      return Promise.resolve(json(JSON.stringify({ messages: ids, resultSizeEstimate: ids.length })));
    }
    const id = /^messages\/([^/]+)$/.exec(path)?.[1];
    if (id !== undefined && url.searchParams.get("format") === "raw") {
      const message = this.messages.get(decodeURIComponent(id));
      if (message === undefined) return Promise.resolve(json('{"error":{"code":404,"message":"Requested entity was not found.","status":"NOT_FOUND"}}', 404));
      return Promise.resolve(json(JSON.stringify({ id, threadId: id, labelIds: message.labels, raw: Buffer.from(message.bytes).toString("base64url") })));
    }
    throw new Error(`unexpected URL ${input}`);
  };

  count(prefix: string): number {
    return this.calls.filter((call) => call.startsWith(prefix)).length;
  }

  private history(start: string): Response {
    const answer = this.histories.get(start) ?? { changes: [], historyId: start };
    if ("status" in answer) return json(answer.body ?? "{}", answer.status, answer.headers);
    const history = answer.changes.map((change, i) => ({
      id: String(Number(start) + i + 1),
      ...(change.added === undefined ? {} : { messagesAdded: [{ message: { id: change.added.id, threadId: change.added.id, labelIds: change.added.labels } }] }),
      ...(change.deleted === undefined ? {} : { messagesDeleted: [{ message: { id: change.deleted, threadId: change.deleted } }] }),
    }));
    return json(JSON.stringify({ history, historyId: answer.historyId }));
  }
}

export function json(body: string, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(status === 204 ? null : body, { status, headers: { "content-type": "application/json", ...headers } });
}

export interface MailParts {
  messageId: string;
  subject?: string;
  text?: string;
  /** Written above everything else, top first, as receiving servers prepend. */
  authResults?: readonly string[];
  pdf?: readonly (readonly string[])[];
}

/** An invented RFC 5322 message; a PDF goes as a base64 part of a `multipart/mixed`. */
export function rawMail(parts: MailParts): Uint8Array {
  const headers = [
    ...(parts.authResults ?? []).map((value) => `Authentication-Results: ${value}`),
    `Message-ID: <${parts.messageId}>`,
    "Date: Tue, 03 Nov 2026 09:15:00 +0100",
    "From: Bob Beispiel <bob@example.org>",
    "To: Anna Muster <anna@example.org>",
    `Subject: ${parts.subject ?? "Lieferzeit der Haken"}`,
    "MIME-Version: 1.0",
  ];
  const text = parts.text ?? "Hallo Anna,\r\nbitte die Lieferzeit der Haken bis Freitag bestätigen.\r\n";
  if (parts.pdf === undefined) return Buffer.from(`${headers.join("\r\n")}\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n${text}`, "utf8");
  const pdf = Buffer.from(pdfWithPages(parts.pdf)).toString("base64").replace(/.{76}/g, "$&\r\n");
  const body = [
    "--b1",
    "Content-Type: text/plain; charset=utf-8",
    "",
    text,
    "--b1",
    'Content-Type: application/pdf; name="angebot.pdf"',
    'Content-Disposition: attachment; filename="angebot.pdf"',
    "Content-Transfer-Encoding: base64",
    "",
    pdf,
    "--b1--",
    "",
  ].join("\r\n");
  return Buffer.from(`${headers.join("\r\n")}\r\nContent-Type: multipart/mixed; boundary="b1"\r\n\r\n${body}`, "utf8");
}
