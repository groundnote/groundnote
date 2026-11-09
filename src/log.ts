export type LogFields = Readonly<Record<string, string | number | boolean | null | Readonly<Record<string, number>>>>;

/** JSON-lines logger. Callers pass ids, codes and counts only — never tokens, bodies or source text. */
export interface Logger {
  info(event: string, fields?: LogFields): void;
  warn(event: string, fields?: LogFields): void;
  error(event: string, fields?: LogFields): void;
}

export function jsonLogger(write: (line: string) => void, now: () => Date = () => new Date()): Logger {
  const emit = (level: string, event: string, fields: LogFields = {}): void => {
    write(`${JSON.stringify({ ...fields, at: now().toISOString(), level, event })}\n`);
  };
  return {
    info: (event, fields) => {
      emit("info", event, fields);
    },
    warn: (event, fields) => {
      emit("warn", event, fields);
    },
    error: (event, fields) => {
      emit("error", event, fields);
    },
  };
}
