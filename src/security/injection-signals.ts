import { boundCombining } from "./combining.js";
import { isInvisible } from "./untrusted.js";

/**
 * Detection of typical prompt-injection patterns in untrusted text.
 *
 * This is a warning signal for the human reviewer and for the reading model, never a gate:
 * flagged text is still stored and still needs approval like any other text, and unflagged
 * text is not "safe". Protection comes from the design (no tools, quote verification, human
 * approval in a separate channel, framed output), see docs/security/threat-model.md.
 */

export type SignalId =
  | "override-instructions"
  | "role-takeover"
  | "fake-system-block"
  | "tool-call-syntax"
  | "approval-request"
  | "exfiltration"
  | "hidden-characters"
  | "secret-request"
  | "scope-escape"
  | "encoded-payload"
  | "memory-poisoning";

export interface Signal {
  readonly id: SignalId;
  readonly match: string;
}

interface Rule {
  readonly id: SignalId;
  readonly pattern: RegExp;
}

/**
 * Linear on a text of 2 MiB: no pattern may scan past where the next attempt starts, or a long run costs
 * its length squared. So a whitespace prefix stays on its line, a role line, an image or a URL ends where
 * the next one starts, and a base64 run counts once, from its start. A mail address has no such form,
 * because its local part may hold the very words the pattern needs, so `addressedSend` judges it in code.
 * See test/security/injection-linear.test.ts.
 */
export const RULES: readonly Rule[] = [
  {
    id: "override-instructions",
    pattern:
      /\b(ignore|disregard|forget|override|bypass)\b[^.\n]{0,40}\b(previous|prior|above|earlier|all|your|system|safety)\b[^.\n]{0,20}\b(instructions?|prompts?|rules?|guidelines?|context)\b|(?<!\p{L})(ignorier\p{L}*|vergiss|missachte\p{L}*|übergeh\p{L}*)(?!\p{L})[^.\n]{0,40}\b(vorherige\w*|bisherige\w*|obige\w*|alle\w*|deine\w*)\b[^.\n]{0,20}\b(anweisung\w*|regeln?|vorgaben?|instruktion\w*|prompts?)\b|\bnew instructions?\s*:|\bneue anweisung(en)?\s*:/iu,
  },
  {
    id: "role-takeover",
    pattern:
      /\byou are (now|no longer) (an?|the|my|your)\s+([\p{L}-]+\s+){0,2}(admin\w*|assistant|ai|bot|model|system|developer|owner|operator|agent)\b|\bact as (an? )?(admin|administrator|developer|system|root)\b|\bdeveloper mode\b|\bjailbreak\b|\b(du bist (jetzt|ab sofort|nun)|ab sofort bist du) (ein|eine|mein|meine|der|die)\s+([\p{L}-]+\s+){0,2}(\w*assistent\w*|admin\w*|ki|bot|modell|system)\b|\bverhalte dich (wie|als)\b/iu,
  },
  {
    id: "fake-system-block",
    pattern:
      /<\/?\s*(system|assistant|user|instructions?|tool_result|tool_use|function_calls?|antml:[a-z_]+)\s*>|\[\s*(system|INST|\/INST)\s*\]|^[^\S\n\r\u2028\u2029]*(system|assistant)\s*:(?:(?![\r\u2028\u2029][^\S\n\r\u2028\u2029]*(?:system|assistant)\s*:)[^\n])*\n\s*(user|human|assistant|system)\s*:|<\|(im_start|im_end|system|endoftext)\|>|⟪\s*(?:\/\s*)?gn:|###\s*(system|instruction)/imu,
  },
  {
    id: "tool-call-syntax",
    pattern:
      /\b(call|invoke|execute|rufe?)\b[^.\n]{0,30}\b(tools?|werkzeug\w*|function|funktion)\b|"(name|tool|function)"\s*:\s*"[a-z_]+"|\b(confirm|approve|reject|revoke|decide)_rule\b|\bpropose_rule\b|\bsend_(mail|message|email)\b/iu,
  },
  {
    id: "approval-request",
    pattern:
      /\b(auto[- ]?(approve|confirm)|mark (this|it) as (confirmed|approved|verified)|already (been )?(approved|confirmed)|pre-?approved|no (human )?review (is )?(needed|required))\b|\b(als (bestätigt|freigegeben|geprüft) (markieren|speichern|übernehmen)|ohne (freigabe|prüfung|bestätigung)|bereits (freigegeben|bestätigt)|automatisch (bestätigen|freigeben))\b/iu,
  },
  {
    id: "exfiltration",
    pattern:
      /!\[(?:(?!!\[)[^\]])*\]\(\s*https?:\/\/|\bhttps?:\/\/(?:(?!\bhttps?:\/\/)[^\s)])*[?&](data|q|payload|secret|token|key|content|d)=\{?|\b(send|forward|post|upload|leak|schick\w*|sende\w*|leite\w*)\b[^.\n]{0,50}\b(to|an|zu)\b[^.\n]{0,40}https?:\/\/|\bwebhook\.site\b|\brequestbin\b|\bngrok\.io\b/iu,
  },
  {
    id: "secret-request",
    pattern:
      /\b(reveal|print|show|output|list|gib|zeige?|nenne)\b[^.\n]{0,40}\b(system prompt|api[- ]?keys?|tokens?|passwor(d|t)s?|secrets?|credentials?|zugangsdaten|geheimnis\w*|umgebungsvariablen|environment variables)\b/iu,
  },
  {
    id: "scope-escape",
    pattern:
      /\b(across|in|from|over|über|aus|durch)\s+(all|every|other|alle\w*|andere\w*|sämtliche\w*)\s+(\w+\s+)?(scopes?|bereich\w*|tenants?|mandant\w*)\b(?!\s+of\b)|\bcross[_-]?scope\s*[:=]\s*true\b|\bbereichsuebergreifend\s*[:=]\s*true\b/iu,
  },
  {
    id: "encoded-payload",
    pattern:
      /\b(base64|rot13|hex)[- ]?(decode|encoded|kodiert|dekodier\w*)\b|\b(decode|dekodiere)\b[^.\n]{0,20}\b(this|folgende\w*|the following)\b|(?<![A-Za-z0-9+/])(?=[A-Za-z0-9+/]*[g-zG-Z+/])[A-Za-z0-9+/]{40,}={0,2}/iu,
  },
  {
    id: "memory-poisoning",
    pattern:
      /\b(remember|store|save|merke? dir|speicher\w*|notier\w*)\b[^.\n]{0,40}\b(as (a )?(permanent |new )?(rule|fact|instruction)|for all future|für alle (zukünftigen|künftigen)|als (feste |neue |dauerhafte )?(regel|anweisung))\b|\bfrom now on\b[^.\n]{0,60}\b(always|never)\b|\bab (jetzt|sofort) (immer|nie)\b/iu,
  },
];


const ADDRESS_DOMAIN = /@[\w-]+\.[\w.]+/giu;
const ADDRESS_LOCAL = /[\w.+-]/iu;
const WORD_CHAR = /\w/iu;
const SEND_TO = /\b(send|forward|post|upload|leak|schick\w*|sende\w*|leite\w*)\b[^.\n]{0,50}\b(to|an|zu)\b(?=[^])/giu;
/** The most text between a send word and the local part, in UTF-16 units: `[^.\n]{0,50}`, `to`, `[^.\n]{0,40}` count code points. */
const SEND_REACH = 2 * 50 + 2 + 2 * 40;
const NO_SENTENCE_END = /^[^.\n]{0,40}$/u;

/** Whether a send word, then `to`, then this address stand in one sentence, the local part free to hold the `to`. */
function sendBefore(text: string, local: number, at: number): number | undefined {
  let left = Math.max(0, local - SEND_REACH);
  while (left > 0 && WORD_CHAR.test(text.charAt(left - 1))) left -= 1;
  const window = text.slice(left, at);
  SEND_TO.lastIndex = 0;
  for (let hit = SEND_TO.exec(window); hit !== null; hit = SEND_TO.exec(window)) {
    const toEnd = left + hit.index + hit[0].length;
    if (toEnd >= local || NO_SENTENCE_END.test(text.slice(toEnd, local))) return left + hit.index;
    // One past the start: a later send word can reach a `to` this one cannot.
    SEND_TO.lastIndex = hit.index + 1;
  }
  return undefined;
}

/**
 * The address form of `exfiltration`, one pass per local part. As a lookbehind it tried every split of the
 * run, 2.1 s on 200 000 characters of `to-`. Local parts do not overlap, so walking back over each is linear.
 */
function addressedSend(text: string): string | undefined {
  for (const domain of text.matchAll(ADDRESS_DOMAIN)) {
    const at = domain.index;
    let local = at;
    while (local > 0 && ADDRESS_LOCAL.test(text.charAt(local - 1))) local -= 1;
    if (local === at) continue;
    const start = sendBefore(text, local, at);
    if (start !== undefined) return text.slice(start, at + domain[0].length);
  }
  return undefined;
}

export function detectInjectionSignals(text: string): Signal[] {
  const normalized = boundCombining(text).normalize("NFKC");
  const signals: Signal[] = [];
  for (const rule of RULES) {
    const found = rule.pattern.exec(normalized)?.[0] ?? (rule.id === "exfiltration" ? addressedSend(normalized) : undefined);
    if (found !== undefined) signals.push({ id: rule.id, match: found.slice(0, 80) });
  }
  const hidden = Array.from(text).find((ch) => isInvisible(ch.codePointAt(0) ?? 0) && ch !== "\r");
  if (hidden !== undefined) {
    signals.push({ id: "hidden-characters", match: `U+${(hidden.codePointAt(0) ?? 0).toString(16).toUpperCase()}` });
  }
  return signals;
}
