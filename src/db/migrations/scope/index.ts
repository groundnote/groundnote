import type { Migration } from "../../migrate.js";
import { migration as m0001 } from "./0001-init.js";
import { migration as m0002 } from "./0002-graph.js";
import { migration as m0003 } from "./0003-lexical.js";
import { migration as m0004 } from "./0004-approval.js";
import { migration as m0005 } from "./0005-vectors.js";
import { migration as m0006 } from "./0006-redaction.js";
import { migration as m0007 } from "./0007-structure-adoption.js";
import { migration as m0008 } from "./0008-feeders.js";
import { migration as m0009 } from "./0009-expiry.js";
import { migration as m0010 } from "./0010-source-reading.js";

export const scopeMigrations: readonly Migration[] = [m0001, m0002, m0003, m0004, m0005, m0006, m0007, m0008, m0009, m0010];
