/** Prints what is left for a person per mode (docs/structure-adoption.md §11). Usage: `pnpm eval:structure`. */
import { runLoad } from "./load.js";

const rows = [
  runLoad("autonomous", "spread"),
  runLoad("classified", "spread"),
  runLoad("manual", "spread"),
  runLoad("autonomous", "backfill"),
  runLoad("classified", "backfill"),
  runLoad("manual", "backfill"),
];
process.stdout.write(`${JSON.stringify(rows, null, 2)}\n`);
