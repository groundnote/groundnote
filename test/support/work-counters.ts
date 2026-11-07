/**
 * Measures for tests that bound how much work code does. A wall-clock threshold says more about the
 * other processes on the machine than about the code, so `pnpm test` under load turned it red.
 */

/** Map iterators share this prototype: its `next` is one step of any walk over a Map. */
export const MAP_ITERATOR_PROTOTYPE = Object.getPrototypeOf(new Map().keys()) as object;

/** Calls of the given methods while `body` runs, the methods restored afterwards. */
export function countCalls(methods: readonly (readonly [object, string])[], body: () => void): number {
  let calls = 0;
  const restore = methods.map(([owner, name]) => {
    const original = Reflect.get(owner, name) as (...args: unknown[]) => unknown;
    Reflect.set(owner, name, function (this: unknown, ...args: unknown[]): unknown {
      calls += 1;
      return Reflect.apply(original, this, args);
    });
    return () => Reflect.set(owner, name, original);
  });
  try {
    body();
  } finally {
    for (const undo of restore) undo();
  }
  return calls;
}

/**
 * A clock of the CPU time this process spends from now on, in ms. It stands still while the process
 * waits for a core, unlike the wall clock. For work no counter reaches, above all inside a regex.
 */
export function cpuClock(): () => number {
  const started = process.cpuUsage();
  return () => {
    const { user, system } = process.cpuUsage(started);
    return (user + system) / 1000;
  };
}
