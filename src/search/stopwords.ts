export type Language = "de" | "en";

const DE = [
  "aber", "alle", "allem", "allen", "aller", "alles", "als", "also", "am", "an", "ander", "andere",
  "anderen", "auch", "auf", "aus", "bei", "beim", "bin", "bis", "bist", "da", "damit", "dann", "das",
  "dass", "dein", "deine", "dem", "den", "denn", "der", "des", "dich", "die", "dies", "diese",
  "diesem", "diesen", "dieser", "dieses", "dir", "doch", "dort", "du", "durch", "ein", "eine",
  "einem", "einen", "einer", "eines", "er", "es", "euch", "euer", "für", "gegen", "hab", "habe",
  "haben", "hat", "hatte", "hier", "hin", "hinter", "ich", "ihm", "ihn", "ihnen", "ihr", "ihre",
  "im", "immer", "in", "ins", "ist", "ja", "jede", "jedem", "jeden", "jeder", "jetzt", "kann",
  "kein", "keine", "man", "mehr", "mein", "meine", "mich", "mir", "mit", "muss", "müssen", "nach",
  "nicht", "noch", "nun", "nur", "ob", "oder", "ohne", "sehr", "sein", "seine", "sich", "sie",
  "sind", "so", "soll", "sollen", "sonst", "über", "um", "und", "uns", "unser", "unter", "vom",
  "von", "vor", "war", "waren", "was", "weil", "welche", "wenn", "wer", "werden", "wie", "wieder",
  "will", "wir", "wird", "wo", "zu", "zum", "zur", "zwischen",
];

const EN = [
  "a", "about", "after", "all", "also", "an", "and", "any", "are", "as", "at", "be", "been",
  "before", "being", "but", "by", "can", "could", "did", "do", "does", "for", "from", "had", "has",
  "have", "he", "her", "here", "him", "his", "how", "if", "in", "into", "is", "it", "its", "just",
  "may", "me", "more", "must", "my", "near", "no", "not", "of", "on", "only", "or", "our", "out",
  "over", "shall", "she", "should", "so", "some", "such", "than", "that", "the", "their", "them",
  "then", "there", "these", "they", "this", "those", "to", "too", "under", "up", "us", "very",
  "was", "we", "were", "what", "when", "where", "which", "who", "why", "will", "with", "would",
  "you", "your",
];

const LISTS: Record<Language, ReadonlySet<string>> = { de: new Set(DE), en: new Set(EN) };

export function isStopword(token: string, languages: readonly Language[]): boolean {
  return languages.some((language) => LISTS[language].has(token));
}
