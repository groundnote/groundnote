import { readFileSync } from "node:fs";

/** Files of the repository that name a case id of the operator's eval set (docs/memory.md §10). */
export function filesNamingCases(files: readonly string[], ids: readonly string[]): string[] {
  if (ids.length === 0) return [];
  return files.filter((file) => {
    let text: string;
    try {
      text = readFileSync(file, "utf8");
    } catch {
      return false;
    }
    return ids.some((id) => text.includes(id));
  });
}
