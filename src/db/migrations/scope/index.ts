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
import { migration as m0011 } from "./0011-memory-operations.js";
import { migration as m0012 } from "./0012-kinds.js";
import { migration as m0013 } from "./0013-reading-index.js";
import { migration as m0014 } from "./0014-identity.js";
import { migration as m0017 } from "./0017-extraction.js";
import { migration as m0020 } from "./0020-notion-sources.js";
import { migration as m0023 } from "./0023-knowledge-page.js";
import { migration as m0024 } from "./0024-outbound-log.js";
import { migration as m0029 } from "./0029-merge-dismissal.js";
import { migration as m0030 } from "./0030-proposal-expiry.js";
import { migration as m0031 } from "./0031-heading-path.js";
import { migration as m0032 } from "./0032-passages.js";
import { migration as m0033 } from "./0033-replaced-by-source-version.js";
import { migration as m0034 } from "./0034-rejected-code.js";
import { migration as m0035 } from "./0035-mail-title-nullable.js";
import { migration as m0036 } from "./0036-usage-cache-split.js";
import { migration as m0037 } from "./0037-extraction-batch.js";
import { migration as m0038 } from "./0038-link-follows-proposal.js";
import { migration as m0039 } from "./0039-extraction-batch-failures.js";
import { migration as m0040 } from "./0040-sealed.js";
import { migration as m0041 } from "./0041-sealed-pin-confirm.js";
import { migration as m0042 } from "./0042-sealed-rebase.js";
import { migration as m0043 } from "./0043-review-via.js";
import { migration as m0044 } from "./0044-sealed-blob-epoch.js";

export const scopeMigrations: readonly Migration[] = [
  m0001, m0002, m0003, m0004, m0005, m0006, m0007, m0008, m0009, m0010, m0011, m0012, m0013, m0014, m0017, m0020, m0023, m0024, m0029, m0030, m0031, m0032, m0033, m0034, m0035, m0036, m0037, m0038, m0039, m0040, m0041, m0042, m0043, m0044,
];
