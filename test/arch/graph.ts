import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import ts from "typescript";

export const ROOT = resolve(import.meta.dirname, "../..");
export const SRC = join(ROOT, "src");

/** Every `.ts` file under `dir`, as a path relative to the repository root with `/` separators. */
export function sourceFiles(dir: string = SRC): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) out.push(...sourceFiles(path));
    else if (name.endsWith(".ts")) out.push(relative(ROOT, path).split(sep).join("/"));
  }
  return out.sort();
}

export function parse(file: string): ts.SourceFile {
  return ts.createSourceFile(file, readFileSync(join(ROOT, file), "utf8"), ts.ScriptTarget.Latest, true);
}

interface Specifier {
  text: string;
  dynamic: boolean;
  /** `import type` or `export type`, which load nothing; `import { type X }` still loads its module. */
  typeOnly: boolean;
}

function specifiers(source: ts.SourceFile): Specifier[] {
  const found: Specifier[] = [];
  const visit = (node: ts.Node): void => {
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier !== undefined) {
      const typeOnly = ts.isImportDeclaration(node) ? node.importClause?.phaseModifier === ts.SyntaxKind.TypeKeyword : node.isTypeOnly;
      if (ts.isStringLiteral(node.moduleSpecifier)) found.push({ text: node.moduleSpecifier.text, dynamic: false, typeOnly });
    }
    if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      const [argument] = node.arguments;
      // A non-literal argument is recorded as `<computed>`, so a test can refuse it.
      found.push({ text: argument !== undefined && ts.isStringLiteralLike(argument) ? argument.text : "<computed>", dynamic: true, typeOnly: false });
    }
    if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
      const expression = node.moduleReference.expression;
      if (ts.isStringLiteralLike(expression)) found.push({ text: expression.text, dynamic: false, typeOnly: false });
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

function resolveFrom(file: string, specifier: string): string {
  return relative(ROOT, resolve(dirname(join(ROOT, file)), specifier.replace(/\.js$/, ".ts"))).split(sep).join("/");
}

/** Relative imports of a file resolved to repository paths (`./x.js` → `src/.../x.ts`); static and dynamic. */
export function relativeImports(file: string): string[] {
  return specifiers(parse(file))
    .filter((s) => s.text.startsWith("."))
    .map((s) => resolveFrom(file, s.text));
}

/** Static relative imports only (`import`, `export … from`, `import x = require(…)`), no `import()`. */
export function staticRelativeImports(file: string): string[] {
  return specifiers(parse(file))
    .filter((s) => !s.dynamic && s.text.startsWith("."))
    .map((s) => resolveFrom(file, s.text));
}

/** Static relative imports that load their module when the file loads: without `import type` and `export type`. */
export function runtimeRelativeImports(file: string): string[] {
  return specifiers(parse(file))
    .filter((s) => !s.dynamic && !s.typeOnly && s.text.startsWith("."))
    .map((s) => resolveFrom(file, s.text));
}

/** The specifiers of every dynamic `import()` in a file, as written (`<computed>` for a non-literal). */
export function dynamicImports(file: string): string[] {
  return specifiers(parse(file))
    .filter((s) => s.dynamic)
    .map((s) => s.text);
}

/** The import graph of `src/`: file → relative imports (static and dynamic). */
export function importGraph(): Map<string, string[]> {
  return new Map(sourceFiles().map((file) => [file, relativeImports(file)]));
}

/** The static import graph of `src/`: file → static relative imports. */
export function staticImportGraph(): Map<string, string[]> {
  return new Map(sourceFiles().map((file) => [file, staticRelativeImports(file)]));
}

/** The graph of what each file of `src/` loads when it loads: file → runtime relative imports. */
export function runtimeImportGraph(): Map<string, string[]> {
  return new Map(sourceFiles().map((file) => [file, runtimeRelativeImports(file)]));
}

/** Cycles of `graph`, one per back edge found, as files in order with the first repeated at the end; empty exactly when `graph` has none. */
export function cycles(graph: ReadonlyMap<string, readonly string[]>): string[][] {
  const found: string[][] = [];
  const done = new Set<string>();
  const path: string[] = [];
  const onPath = new Set<string>();
  const visit = (file: string): void => {
    if (onPath.has(file)) {
      found.push([...path.slice(path.indexOf(file)), file]);
      return;
    }
    if (done.has(file)) return;
    path.push(file);
    onPath.add(file);
    for (const target of graph.get(file) ?? []) visit(target);
    onPath.delete(file);
    path.pop();
    done.add(file);
  };
  for (const file of graph.keys()) visit(file);
  return found;
}

/** Transitive relative-import closure of the given files, including the files themselves. */
export function closure(graph: ReadonlyMap<string, readonly string[]>, roots: readonly string[]): Set<string> {
  const seen = new Set<string>();
  const stack = [...roots];
  for (let file = stack.pop(); file !== undefined; file = stack.pop()) {
    if (seen.has(file)) continue;
    seen.add(file);
    stack.push(...(graph.get(file) ?? []));
  }
  return seen;
}

const REGISTER_METHODS: ReadonlySet<string> = new Set(["registerTool", "tool", "registerPrompt", "prompt"]);

/** Names of MCP tools and prompts registered via `registerTool`/`tool`/`registerPrompt`/`prompt(name, …)`. */
export function registeredToolNames(file: string): string[] {
  const names: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      const method = node.expression.name.text;
      const [first] = node.arguments;
      if (REGISTER_METHODS.has(method) && first !== undefined && ts.isStringLiteralLike(first)) {
        names.push(first.text);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(parse(file));
  return names;
}
