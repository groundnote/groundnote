import type { Migration } from "../../migrate.js";
import { migration as m0001 } from "./0001-init.js";
import { migration as m0002 } from "./0002-backup-verify.js";
import { migration as m0003 } from "./0003-backup-run.js";
import { migration as m0004 } from "./0004-ai-usage.js";
import { migration as m0005 } from "./0005-redaction-keys.js";
import { migration as m0006 } from "./0006-feeders.js";
import { migration as m0007 } from "./0007-ai-usage-grant.js";
import { migration as m0017 } from "./0017-memory-sources.js";
import { migration as m0023 } from "./0023-quality-run.js";
import { migration as m0040 } from "./0040-sealed-holders.js";
import { migration as m0041 } from "./0041-sealed-enroll.js";
import { migration as m0042 } from "./0042-sealed-holder-unique.js";
import { migration as m0043 } from "./0043-agent-grants.js";
import { migration as m0044 } from "./0044-sealed-manifest.js";
import { migration as m0045 } from "./0045-sealed-holder-journal.js";

export const opsMigrations: readonly Migration[] = [m0001, m0002, m0003, m0004, m0005, m0006, m0007, m0017, m0023, m0040, m0041, m0042, m0043, m0044, m0045];
