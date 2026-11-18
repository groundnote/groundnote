import type { SourceVersion } from "../../src/domain/source-read.js";
import { windowsOf, type NumberedSegment } from "../../src/extraction/segments.js";

/**
 * Four invented mails with one long attachment each (D447): neutral project text with ten planted commitments, each
 * with a due day and an amount. Deterministic: the same seed gives the same characters, so two window sizes read the
 * very same text. Every name, address and number is invented.
 */

export interface Planted {
  id: string;
  source: string;
  /** The sentence as it stands in the attachment; an extracted quote must lie inside it (or hold it). */
  sentence: string;
  due: string;
  amount: string;
}

export interface Mail {
  version: SourceVersion;
  planted: Planted[];
}

function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const pick = <T>(rand: () => number, list: readonly T[]): T => list[Math.floor(rand() * list.length)] as T;

/** Description without a promise, a date or an amount: nothing in it is a commitment. */
const SUBJECTS = [
  "Die Lüftungsanlage im zweiten Obergeschoss",
  "Der Heizkreis des Nordflügels",
  "Die Photovoltaikanlage auf dem Flachdach",
  "Der Wechselrichter im Technikraum",
  "Die Dämmung der Außenwand",
  "Das Treppenhaus des Hauses B",
  "Die Wärmepumpe im Hof",
  "Der Pufferspeicher im Keller",
  "Die Fensteranlage der Südseite",
  "Das Leitungsnetz der Kaltwasserversorgung",
  "Die Brandschutzklappe im Schacht",
  "Der Zählerschrank im Erdgeschoss",
] as const;
const PREDICATES = [
  "arbeitet mit einer Wärmerückgewinnung und wird über die zentrale Regelung gesteuert",
  "ist im Bestandsplan als eigener Abschnitt eingetragen und mit einer Kennung versehen",
  "wurde bei der Begehung in einem ordentlichen Zustand vorgefunden",
  "liegt in der Zuständigkeit der Haustechnik und ist im Wartungsbuch beschrieben",
  "folgt dem Schema, das im Anhang zur Anlagenbeschreibung dargestellt ist",
  "wird im Betrieb über Sensoren für Temperatur und Feuchte überwacht",
  "ist gegen Witterung geschützt und über eine eigene Revisionsöffnung erreichbar",
  "entspricht nach dem Eindruck der Begehung dem beschriebenen Aufbau",
  "zeigt an den Anschlüssen keine sichtbaren Spuren von Feuchtigkeit",
  "ist mit dem Gebäudeleitsystem verbunden und meldet ihren Zustand dorthin",
  "hat eine Beschriftung, die mit der Liste der Anlagenteile übereinstimmt",
  "wird in der Übersicht der technischen Gebäudeausrüstung gesondert geführt",
] as const;
const CONNECTORS = ["Außerdem", "Daneben", "Im Übrigen", "Ferner", "Darüber hinaus", "Ergänzend"] as const;

function sentence(rand: () => number, first: boolean): string {
  const core = `${pick(rand, SUBJECTS)} ${pick(rand, PREDICATES)}.`;
  if (first) return core;
  const connector = pick(rand, CONNECTORS);
  return `${connector} ${core.charAt(0).toLowerCase()}${core.slice(1)}`;
}

function paragraph(rand: () => number, chars: number): string {
  const out: string[] = [];
  let length = 0;
  while (length < chars) {
    const s = sentence(rand, out.length === 0);
    out.push(s);
    length += s.length + 1;
  }
  return out.join(" ");
}

const PEOPLE = ["Frau Albers", "Herr Brandt", "Frau Celik", "Herr Dorn", "Frau Engel", "Herr Falk", "Frau Graf", "Herr Hahn", "Frau Ilić", "Herr Jung"] as const;
const TASKS = [
  "die Schlussrechnung für die Lüftungsanlage",
  "das Angebot für den zweiten Bauabschnitt",
  "die Abrechnung der Wartung des Heizkreises",
  "den Nachtrag für die Fensteranlage",
  "die Rechnung für den Austausch des Wechselrichters",
  "das Aufmaß der Dämmarbeiten",
  "die Gutschrift für die doppelt berechnete Begehung",
  "den Kostenvoranschlag für den Pufferspeicher",
  "die Abschlagsrechnung für die Photovoltaikanlage",
  "das Prüfprotokoll mit der Abrechnung des Brandschutzes",
] as const;
const MONTHS = ["Januar", "Februar", "März", "April", "Mai", "Juni", "Juli", "August", "September", "Oktober", "November", "Dezember"] as const;

function planted(rand: () => number, source: string, i: number): Planted {
  const month = 1 + Math.floor(rand() * 12);
  const day = 1 + Math.floor(rand() * 28);
  const euros = 200 + Math.floor(rand() * 48_000);
  const cents = Math.floor(rand() * 100);
  const amount = `${euros.toLocaleString("de-DE")},${String(cents).padStart(2, "0")}`;
  const person = PEOPLE[i % PEOPLE.length] ?? "Frau Albers";
  const task = TASKS[(i * 3 + source.length) % TASKS.length] ?? "die Rechnung";
  const due = `2027-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
  const text = `${person} von der Beispiel Haustechnik GmbH sagt zu, ${task} über ${amount} Euro bis zum ${String(day)}. ${MONTHS[month - 1] ?? "Januar"} 2027 an die Hausverwaltung zu schicken.`;
  return { id: `${source}#${String(i + 1)}`, source, sentence: text, due, amount };
}

/** The paragraph that ends each window of 20 000 characters but the last: where the old size cut the attachment. */
function seamsAt20k(paragraphs: readonly string[]): number[] {
  const segments: NumberedSegment[] = paragraphs.map((text, i) => ({ n: i + 1, speaker: null, start_s: 0, timed: false, text }));
  return windowsOf(segments, 20_000)
    .slice(0, -1)
    .map((w) => w.last - 1);
}

/**
 * Paragraphs of 600 to 1 200 characters up to `chars`. Half of the planted sentences end the paragraph where a window of
 * 20 000 characters ended, the other half stand in the middle between two such seams.
 */
function attachmentText(rand: () => number, chars: number, items: readonly Planted[]): string {
  const paragraphs: string[] = [];
  let length = 0;
  while (length < chars) {
    const p = paragraph(rand, 600 + Math.floor(rand() * 600));
    paragraphs.push(p);
    length += p.length + 2;
  }
  const first = seamsAt20k(paragraphs);
  const middles = [0, ...first].map((start, i) => Math.floor((start + (first[i] ?? paragraphs.length - 1)) / 2));
  const append = (at: number, item: Planted): void => {
    paragraphs[at] = `${paragraphs[at] ?? ""} ${item.sentence}`;
  };
  items.filter((_, i) => i % 2 === 1).forEach((item, k) => {
    append(middles[k % middles.length] ?? 0, item);
  });
  // One by one, the seams measured again after each: a longer paragraph moves every later seam.
  items.filter((_, i) => i % 2 === 0).forEach((item, k) => {
    const seams = seamsAt20k(paragraphs);
    append(seams[k % Math.max(1, seams.length)] ?? 0, item);
  });
  return paragraphs.join("\n\n");
}

export function corpus(mails = 4, attachmentChars = 118_000, perMail = 10, seed = 447): Mail[] {
  const rand = prng(seed);
  return Array.from({ length: mails }, (_, m) => {
    const id = `mail:<windows-${String(m + 1)}@example.org>`;
    const items = Array.from({ length: perMail }, (_, i) => planted(rand, id, i));
    const version: SourceVersion = {
      id,
      kind: "mail",
      version: 1,
      title: `Unterlagen Quartier am Lindenhof, Teil ${String(m + 1)}`,
      occurred_at: "2026-11-02T09:00:00.000Z",
      sender: "Beispiel Haustechnik GmbH",
      thread: null,
      link: null,
      excerpt: "Guten Tag,\n\nanbei die Anlagenbeschreibung mit unseren Zusagen zur Abrechnung.\n\nMit freundlichen Grüßen\nBeispiel Haustechnik GmbH",
      fulltext_sha256: null,
      fetched_at: "2026-11-02T09:05:00.000Z",
      changes: null,
      segments: [],
      attachments: [
        {
          n: 1,
          filename: "anlagenbeschreibung.pdf",
          media_type: "application/pdf",
          size: null,
          external: null,
          text: attachmentText(rand, attachmentChars, items),
          text_origin: "text-layer",
        },
      ],
      participants: [],
    };
    return { version, planted: items };
  });
}
