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

/**
 * CPU time of this thread in ms. Wall time also counts the time the thread waits for a core: under a
 * load above 20 a run of 10 ms fits one time slice and a run of 40 ms is preempted, so a linear pattern
 * looked quadratic.
 */
export function threadCpuMs(): number {
  const used = process.threadCpuUsage();
  return (used.user + used.system) / 1000;
}

function timed(run: (text: string) => unknown, text: string): number {
  const started = threadCpuMs();
  run(text);
  return threadCpuMs() - started;
}

/** Below this a doubling says nothing: the clock and the JIT outweigh the work. */
const FLOOR_MS = 12;
/** Quadratic work doubles fourfold, linear twofold; a noisy linear run stays well under this. */
const MAX_RATIO = 3;
const ATTEMPTS = 3;

/**
 * The best of a few runs of two texts, taken in turns: a change of the machine's load during the
 * measurement then reaches both alike instead of one, which is what bent a ratio under a load above 20.
 */
function bestOfPair(run: (text: string) => unknown, a: string, b: string, attempts: number): [number, number] {
  let aMs = Number.POSITIVE_INFINITY;
  let bMs = Number.POSITIVE_INFINITY;
  for (let i = 0; i < attempts; i++) {
    aMs = Math.min(aMs, timed(run, a));
    bMs = Math.min(bMs, timed(run, b));
  }
  return [aMs, bMs];
}

export interface Superlinear {
  shape: string;
  smallMs: number;
  largeMs: number;
}

/** Twice the text takes more than {@link MAX_RATIO} times as long, measured in turns. */
function grows(run: (text: string) => unknown, shape: Shape, chars: number): { smallMs: number; largeMs: number } | null {
  const [smallMs, largeMs] = bestOfPair(run, shape.of(chars), shape.of(2 * chars), ATTEMPTS);
  return largeMs >= FLOOR_MS && largeMs > MAX_RATIO * Math.max(smallMs, 1) ? { smallMs, largeMs } : null;
}

/**
 * The shapes on which `run` takes more than linear time from `chars` to twice `chars`. A shape counts only
 * when the next doubling grows as much again, and both hold on a second measurement: quadratic work
 * bends every ratio every time, a pause or a late JIT tier bends one.
 */
export function superlinearShapes(run: (text: string) => unknown, shapes: readonly Shape[], chars: number): Superlinear[] {
  const found: Superlinear[] = [];
  for (const shape of shapes) {
    if (timed(run, shape.of(2 * chars)) < FLOOR_MS) continue;
    const first = grows(run, shape, chars);
    if (first === null || grows(run, shape, 2 * chars) === null) continue;
    if (grows(run, shape, chars) === null || grows(run, shape, 2 * chars) === null) continue;
    found.push({ shape: shape.name, ...first });
  }
  return found;
}
