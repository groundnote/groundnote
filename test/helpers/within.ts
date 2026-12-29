import { createContext, Script } from "node:vm";

/**
 * Runs synchronous code that must end: a loop that never does blocks the test runner's own timeout as well, and `vm` is
 * the one limit that interrupts it.
 */
export function within<T>(ms: number, run: () => T): T {
  const box: { run: () => void; result?: T } = {
    run: () => {
      box.result = run();
    },
  };
  new Script("run()").runInContext(createContext(box), { timeout: ms });
  return box.result as T;
}
