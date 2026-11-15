import type { SealedConfig } from "../../config/sealed.js";
import type { ReportMissingReason, ReportRead } from "../../sealed/integrity-report.js";
import type { Finding } from "../schemas.js";
import { fail, NO_HOST, ok, skip } from "./checks.js";

/**
 * `sealed-integrity-report` (architecture.md §16.16, 4f-1b): the report the service would serve, read by the service's own
 * reader with doctor's mount table, so a run inside the container sees the container's mounts. It fails only while the
 * key-holder channel is open, since only holders ask for the report. Message and remedy reach the terminal through
 * `visible()` of `doctor/run.ts`; the report's content never enters them.
 */

const ID = "sealed-integrity-report";

const GUIDE = "docs/guide/host-integrity.md";

export interface IntegrityReportFacts {
  host: boolean;
  /** The parsed config; undefined when groundnote.json is unreadable. */
  config: { sealed?: SealedConfig | undefined } | undefined;
  /** The reader's answer for `sealed.integrity.report_dir`; null when that key is not set. */
  read: ReportRead | null;
}

const PROBLEM: Readonly<Record<ReportMissingReason, { message: (dir: string) => string; remedy: (dir: string) => string }>> = {
  writable: {
    message: (dir) => `${dir} is no read-only mount in /proc/self/mountinfo, or its report.json does not belong to uid 0 or is writable by group or others`,
    remedy: (dir) => `mount the directory read-only into the container (\`-v ${dir}:${dir}:ro\`) and let the reporter write report.json as root with mode 0644, as ${GUIDE} shows`,
  },
  absent: {
    message: (dir) => `no report.json in ${dir}`,
    remedy: () => `on the host, check the reporter's timer and its last run (\`systemctl status groundnote-integrity-report.timer\`, \`journalctl -u groundnote-integrity-report.service\`) and that the mount names the reporter's directory (${GUIDE})`,
  },
  stale: {
    message: (dir) => `report.json in ${dir} is older than 45 minutes or more than 5 minutes ahead of this clock`,
    remedy: () => `on the host, check that the reporter runs every 15 minutes (\`journalctl -u groundnote-integrity-report.service\`; a walk past its timeout writes no report) and that host and container clocks agree (${GUIDE})`,
  },
  unreadable: {
    message: (dir) => `report.json in ${dir} cannot be read: no regular file, more than 64 KiB, or not the report's schema`,
    remedy: () => `install the reporter of the service's version and run it once on the host (\`systemctl start groundnote-integrity-report.service\`), as ${GUIDE} shows`,
  },
};

export function checkSealedIntegrityReport(facts: IntegrityReportFacts): Finding {
  if (!facts.host) return skip(ID, NO_HOST);
  if (facts.config === undefined) return skip(ID, "groundnote.json unreadable (see config-file)");
  const sealed = facts.config.sealed;
  if (sealed?.channel === undefined) return skip(ID, "no sealed.channel in groundnote.json, so no holder asks for the report");
  const dir = sealed.integrity?.report_dir;
  if (dir === undefined || facts.read === null) {
    return fail(ID, "sealed.channel is set, but sealed.integrity.report_dir is not, so the service has no report to serve", `install the reporter on the host, mount its directory read-only into the container and set sealed.integrity.report_dir to it (${GUIDE})`);
  }
  const read = facts.read;
  if (read.ok) return ok(ID, `report.json in ${dir} is read-only, owned by root and from ${read.report.at}`);
  const problem = PROBLEM[read.reason];
  return fail(ID, `${problem.message(dir)} (${read.code}, reason ${read.reason})`, problem.remedy(dir));
}
