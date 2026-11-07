// Writes the German recording and the narrow phone versions of the terminal demo.
// The German result lines are read from the raw run in src/img/demo-search-de.source.md, the English
// ones are those of assets/readme/demo-search.svg; timing and colours follow the English recording.
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const OUT = path.join(path.dirname(fileURLToPath(import.meta.url)), "../src/img");
const CHAR = 8.434;
const PAD = 22;
const NARROW_COLUMNS = 44;
const LABEL_COLUMNS = 8;
const SANS = "-apple-system, BlinkMacSystemFont, 'Segoe UI', 'Noto Sans', Helvetica, Arial, sans-serif";
const MONO = "ui-monospace, SFMono-Regular, Menlo, Consolas, 'Liberation Mono', monospace";
const COMMENT = "#9AA59E";
const PROMPT = "#7CC49A";
const TEXT = "#E8E4DA";
const LABEL = "#9CC9B0";
const QUOTE = "#E59A6B";

const EN = {
  bar: "local demo instance, invented data",
  title: "A search against a local Groundnote instance",
  desc: "A customer asks for a frame in RAL 9005 by Friday. curl sends the text to /v1/search. The answer: stage a ran, b and c are off, and the rule “Matte black frames: add two curing days and quote at least a week” comes back with the quote, the March meeting at minute 7:16 and the speaker. It was found via the synonym matte black.",
  comments: ["# A customer mail from November.", "# The rule was said in a meeting in March."],
  narrowCommand: [
    "curl -s localhost:8794/v1/search \\",
    '  -H "authorization: Bearer $GN_TOKEN" \\',
    "  --json '{\"scopes\":[\"workshop\"],",
    '    "text":"Could you paint my frame in RAL',
    "    9005 by Friday?\"}' \\",
    "  | jq -r -f examples/demo/hit.jq",
  ],
  output: [
    ["stages", "a ran, b off, c off"],
    ["rule", "Matte black frames: add two curing days and quote at least a week."],
    ["said", "2026-03-12 by Mara, minute 7:16"],
    ["source", "meeting workshop-weekly-2026-03-12"],
    ["quote", '"matte black frames need two extra days in the oven"', QUOTE],
    ["via", "fram, frame, matte black, paint"],
  ],
};

const DE = {
  bar: "lokale Demo-Instanz, erfundene Daten",
  title: "Eine Suche in einer lokalen Groundnote-Instanz",
  desc: "Ein Kunde fragt nach einem Rahmen in RAL 9005 bis Freitag. curl schickt den Text an /v1/search. Die Antwort: Stufe a ist gelaufen, b und c sind aus, und die Regel „Mattschwarz: zwei Ofentage mehr, mindestens eine Woche zusagen.“ kommt mit dem Zitat, der Besprechung im März bei Minute 7:16 und der Sprecherin zurück. Gefunden wurde sie über das Synonym mattschwarz.",
  comments: ["# Eine Kundenmail aus dem November.", "# Die Regel fiel im März in der Besprechung."],
  wideCommand: [
    "curl -s localhost:8794/v1/search \\",
    '  -H "authorization: Bearer $GN_TOKEN" \\',
    "  --json '{\"scopes\":[\"werkstatt\"],",
    '  "text":"Könnt ihr meinen Rahmen bis Freitag in RAL 9005 lackieren?"}\' \\',
    "  | jq -r -f demo-search-de.hit.jq",
  ],
  narrowCommand: [
    "curl -s localhost:8794/v1/search \\",
    '  -H "authorization: Bearer $GN_TOKEN" \\',
    "  --json '{\"scopes\":[\"werkstatt\"],",
    '  "text":"Könnt ihr meinen Rahmen bis',
    "  Freitag in RAL 9005 lackieren?\"}' \\",
    "  | jq -r -f demo-search-de.hit.jq",
  ],
  output: await germanOutput(),
};

// The block in the raw run is the single source of the German result lines.
async function germanOutput() {
  const source = await readFile(path.join(OUT, "demo-search-de.source.md"), "utf8");
  const block = source.match(/as shown in the recording:\n\n```text\n([\s\S]*?)\n```/)?.[1];
  if (block === undefined) throw new Error("no output block in demo-search-de.source.md");
  return block.split("\n").map((line) => {
    const label = line.slice(0, LABEL_COLUMNS).trim();
    const value = line.slice(LABEL_COLUMNS);
    return label === "Zitat" ? [label, value, QUOTE] : [label, value];
  });
}

function escapeXml(text) {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#x27;");
}

function tspan(fill, text) {
  return `<tspan fill="${fill}">${escapeXml(text)}</tspan>`;
}

function wrap(text, columns) {
  const lines = [""];
  for (const word of text.split(" ")) {
    const line = lines.at(-1);
    if (line === "") lines[lines.length - 1] = word;
    else if (`${line} ${word}`.length <= columns) lines[lines.length - 1] = `${line} ${word}`;
    else lines.push(word);
  }
  return lines;
}

function outputRows(output, columns) {
  return output.flatMap(([label, value, color = TEXT]) =>
    wrap(value, columns - LABEL_COLUMNS).map((line, i) => ({
      label: i === 0 ? label.padEnd(LABEL_COLUMNS) : " ".repeat(LABEL_COLUMNS),
      value: line,
      color,
    })),
  );
}

function render({ demo, width, command, columns }) {
  const typed = [
    ...demo.comments.map((text) => ({ spans: tspan(COMMENT, text), chars: text.length, instant: true })),
    ...command.map((text, i) => ({
      spans: i === 0 ? tspan(PROMPT, "$ ") + tspan(TEXT, text) : tspan(TEXT, text),
      chars: i === 0 ? text.length + 2 : text.length,
      instant: false,
    })),
  ];
  const keyframes = ["@keyframes kshow{from{opacity:0}to{opacity:1}}"];
  const reduced = [];
  const body = [];
  let at = 0.5;
  typed.forEach((line, i) => {
    const full = (line.chars * CHAR + 16.7).toFixed(1);
    const y = 55 + 22 * i;
    const duration = line.instant ? 0.01 : Number((line.chars * 0.0283).toFixed(2));
    const steps = line.instant ? 1 : line.chars;
    keyframes.push(
      `@keyframes kc${i}{from{width:0}to{width:${full}px}}.c${i}{width:0;animation:kc${i} ${duration.toFixed(2)}s steps(${steps},end) ${at.toFixed(2)}s 1 forwards}`,
    );
    reduced.push(`.c${i}{width:${full}px!important}`);
    body.push(
      `<clipPath id="c${i}"><rect class="c${i}" x="${PAD}" y="${y}" width="${full}" height="22"/></clipPath><text x="${PAD}" y="${y + 16}" clip-path="url(#c${i})" xml:space="preserve">${line.spans}</text>`,
    );
    at += line.instant ? 0.45 : duration + 0.15;
  });
  at += 0.6;
  let y = 55 + 22 * typed.length + 16 + 22;
  outputRows(demo.output, columns).forEach((row, i) => {
    keyframes.push(`.o${i}{opacity:0;animation:kshow .01s linear ${(at + 0.05 * i).toFixed(2)}s 1 forwards}`);
    body.push(
      `<text class="o${i}" x="${PAD}" y="${y}" xml:space="preserve">${tspan(LABEL, row.label)}${tspan(row.color, row.value)}</text>`,
    );
    y += 22;
  });
  const rows = outputRows(demo.output, columns).length;
  const lastOutputAt = at + 0.05 * (rows - 1);
  keyframes.push(`.cur{opacity:0;animation:kshow .01s linear ${(lastOutputAt + 0.75).toFixed(2)}s 1 forwards}`);
  const cursorY = y - 22 + 8;
  const height = cursorY + 37;
  const style = `${keyframes.join("")}@media (prefers-reduced-motion:reduce){[class]{animation:none!important;opacity:1!important}${reduced.join("")}}`;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-labelledby="t d"><title id="t">${escapeXml(demo.title)}</title><desc id="d">${escapeXml(demo.desc)}</desc><style>
${style}
</style><rect x=".5" y=".5" width="${width - 1}" height="${height - 1}" rx="10" fill="#0E1411" stroke="#30363D"/><path d="M1 10.5a9.5 9.5 0 0 1 9.5-9.5h${width - 21}a9.5 9.5 0 0 1 9.5 9.5V38H1z" fill="#18201C"/><circle cx="22" cy="19" r="5.5" fill="#3A4540"/><circle cx="40" cy="19" r="5.5" fill="#3A4540"/><circle cx="58" cy="19" r="5.5" fill="#3A4540"/><text x="${(width / 2 + 16).toFixed(1)}" y="24" font-family="${SANS}" font-size="13" fill="${COMMENT}" text-anchor="middle">${escapeXml(demo.bar)}</text><g font-family="${MONO}" font-size="14">${body.join("")}<rect class="cur" x="${PAD}" y="${cursorY}" width="8.43" height="17" fill="${PROMPT}"/></g></svg>
`;
}

const NARROW_WIDTH = Math.ceil(NARROW_COLUMNS * CHAR) + 2 * PAD;

await writeFile(
  path.join(OUT, "demo-search-de.svg"),
  render({ demo: DE, width: 668, command: DE.wideCommand, columns: 74 }),
);
await writeFile(
  path.join(OUT, "demo-search-de-narrow.svg"),
  render({ demo: DE, width: NARROW_WIDTH, command: DE.narrowCommand, columns: NARROW_COLUMNS }),
);
await writeFile(
  path.join(OUT, "demo-search-narrow.svg"),
  render({ demo: EN, width: NARROW_WIDTH, command: EN.narrowCommand, columns: NARROW_COLUMNS }),
);
