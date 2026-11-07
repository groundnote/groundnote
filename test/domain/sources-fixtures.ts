export function mailRequest(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    scope: "acme",
    source: {
      kind: "mail",
      id: "mail:<abc@example.org>",
      title: "Lieferzeit Haken",
      occurred_at: "2026-03-12T09:00:00Z",
      sender: "einkauf@example.org",
      thread: "mail:<root@example.org>",
      link: null,
    },
    text: "Bei den schwarzen Haken bitte immer erst die Lieferzeit abfragen.",
    attachments: [
      { filename: "liste.pdf", media_type: "application/pdf", size: 1024, external: "paperless:12", text: "Preisliste", text_origin: "ocr" },
      { filename: "foto.heic", media_type: "image/heic", size: null, external: null, text: null, text_origin: null },
    ],
    ...overrides,
  };
}

export function jamieRequest(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    scope: "acme",
    source: {
      kind: "jamie",
      id: "jamie:m-42",
      title: "Weekly",
      occurred_at: "2026-03-12T09:00:00Z",
      sender: null,
      link: "https://jamie.example/m-42",
    },
    segments: [
      { start_s: 0, speaker: "Anna", text: "Guten Morgen." },
      { start_s: 118, speaker: "Bob", text: "Bei den schwarzen Haken müssen wir immer erst die Lieferzeit abfragen." },
      { start_s: 118, speaker: null, text: "Ja." },
    ],
    attachments: [],
    ...overrides,
  };
}
