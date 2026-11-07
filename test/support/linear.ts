/**
 * Inputs that make a backtracking pattern or a scanning loop show its order: runs of one token, of token
 * pairs and of sampled sequences, each alone and behind every token as a head, and with a token behind the
 * run. Deterministic, so a failure names a text that fails again.
 */
export interface Shape {
  name: string;
  of: (chars: number) => string;
}

const fill = (unit: string, chars: number): string => unit.repeat(Math.max(1, Math.ceil(chars / unit.length)));

/** A linear congruence: a run samples the same triples every time. */
function sample(length: number, count: number): number[] {
  let state = 7;
  return Array.from({ length: count }, () => {
    state = (state * 1_103_515_245 + 12_345) % 2_147_483_648;
    return Math.floor(state / 65_536) % length;
  });
}

export function shapesOf(tokens: readonly string[], sequences = 128): Shape[] {
  const units = [...tokens, ...tokens.flatMap((a) => tokens.map((b) => a + b))];
  const picks = sample(tokens.length, sequences * 5);
  for (let i = 0; i < sequences; i++) units.push(picks.slice(i * 5, i * 5 + 3 + (i % 3)).map((pick) => tokens[pick] ?? "").join(""));
  const distinct = [...new Set(units)];
  const shapes: Shape[] = distinct.map((unit) => ({ name: JSON.stringify(unit), of: (chars) => fill(unit, chars) }));
  for (const head of tokens) {
    for (const unit of tokens) {
      shapes.push({ name: `${JSON.stringify(head)} + run of ${JSON.stringify(unit)}`, of: (chars) => head + fill(unit, chars) });
      shapes.push({ name: `run of ${JSON.stringify(head)} + ${JSON.stringify(unit)}`, of: (chars) => fill(head, chars) + unit });
    }
  }
  return shapes;
}

function timed(run: (text: string) => unknown, text: string): number {
  const started = performance.now();
  run(text);
  return performance.now() - started;
}

/** Below this a doubling says nothing: the clock and the JIT outweigh the work. */
const FLOOR_MS = 12;
/** Quadratic work doubles fourfold, linear twofold; a noisy linear run stays well under this. */
const MAX_RATIO = 3;
const ATTEMPTS = 3;

/** The best of a few runs, so a pause of the machine does not count against a pattern. */
function best(run: (text: string) => unknown, text: string, attempts: number): number {
  return Math.min(...Array.from({ length: attempts }, () => timed(run, text)));
}

export interface Superlinear {
  shape: string;
  smallMs: number;
  largeMs: number;
}

/** The shapes on which `run` takes more than linear time from `chars` to twice `chars`. */
export function superlinearShapes(run: (text: string) => unknown, shapes: readonly Shape[], chars: number): Superlinear[] {
  const found: Superlinear[] = [];
  for (const shape of shapes) {
    const large = shape.of(2 * chars);
    if (timed(run, large) < FLOOR_MS) continue;
    const small = shape.of(chars);
    const smallMs = best(run, small, ATTEMPTS);
    const largeMs = best(run, large, ATTEMPTS);
    if (largeMs < FLOOR_MS || largeMs <= MAX_RATIO * Math.max(smallMs, 1)) continue;
    // One more doubling: a pause or a late JIT tier bends one ratio, quadratic work bends every one.
    if (best(run, shape.of(4 * chars), ATTEMPTS) > MAX_RATIO * largeMs) found.push({ shape: shape.name, smallMs, largeMs });
  }
  return found;
}
