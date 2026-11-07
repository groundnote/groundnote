/**
 * Invented raw messages as the Proton Mail Bridge hands them out over `BODY.PEEK[]`: CRLF, RFC 5322
 * headers, addresses only under example.org. A PDF goes in as a base64 part of a multipart/mixed body.
 */

export interface MailSpec {
  id: string | null;
  subject?: string;
  from?: string;
  date?: string;
  body?: string;
  headers?: readonly string[];
  pdf?: { filename: string; bytes: Uint8Array };
}

const BOUNDARY = "=_groundnote_test";

export function rawMail(spec: MailSpec): Uint8Array {
  const headers = [
    ...(spec.headers ?? []),
    ...(spec.id === null ? [] : [`Message-ID: <${spec.id}>`]),
    `Date: ${spec.date ?? "Tue, 03 Nov 2026 09:15:00 +0100"}`,
    `From: ${spec.from ?? "Bob Beispiel <bob@example.org>"}`,
    "To: Anna Muster <anna@example.org>",
    `Subject: ${spec.subject ?? "Lieferzeit der Haken"}`,
    "MIME-Version: 1.0",
  ];
  const body = spec.body ?? "Hallo Anna,\r\nbitte die Lieferzeit der Haken bis Freitag bestätigen.\r\n";
  if (spec.pdf === undefined) {
    return Buffer.from(`${headers.join("\r\n")}\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n${body}`, "utf8");
  }
  const encoded = Buffer.from(spec.pdf.bytes).toString("base64").replace(/.{76}/g, "$&\r\n");
  const parts = [
    `--${BOUNDARY}`,
    "Content-Type: text/plain; charset=utf-8",
    "",
    body,
    `--${BOUNDARY}`,
    `Content-Type: application/pdf; name="${spec.pdf.filename}"`,
    `Content-Disposition: attachment; filename="${spec.pdf.filename}"`,
    "Content-Transfer-Encoding: base64",
    "",
    encoded,
    `--${BOUNDARY}--`,
    "",
  ];
  return Buffer.from(`${headers.join("\r\n")}\r\nContent-Type: multipart/mixed; boundary="${BOUNDARY}"\r\n\r\n${parts.join("\r\n")}`, "utf8");
}
