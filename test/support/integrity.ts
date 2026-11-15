import type { IntegrityReport, IntegrityValues } from "../../src/sealed/statements.js";

// An invented integrity report of a host (architecture.md §16.16) for the manifest's store, routes and channel tests.

const H = (char: string): string => char.repeat(64);
export const REPORT_DIR = "/srv/integrity";
/** A mount table with `REPORT_DIR` read-only, as `readIntegrityReport` needs it. */
export const REPORT_MOUNTS = `22 1 0:21 / / rw,relatime - overlay overlay rw,lowerdir=/x\n42 22 254:1 /srv/gn/reports ${REPORT_DIR} ro,nosuid,nodev,relatime - ext4 /dev/vda1 rw\n`;

export const REPORT_VALUES: IntegrityValues = {
  image: { repo_digest: `example/groundnote@sha256:${H("2")}`, id: `sha256:${H("1")}` },
  start: {
    path: "/usr/local/bin/groundnote", args_sha256: H("3"), user: "1000:1000", privileged: false, read_only: true, network_mode: "bridge",
    pid_mode: "", ipc_mode: "private", userns_mode: "", cap_add: [], cap_drop: ["ALL"], security_opt: ["no-new-privileges"], devices: [],
    sysctls: [], ports: [], mounts: [{ source: "/srv/gn/reports", target: REPORT_DIR, read_only: true, volume: null }], env_names: ["TZ"], env_sha256: H("4"),
  },
  accounts: {
    uid0: ["root"],
    root_groups: [],
    sshd: { authorizedkeysfile: ".ssh/authorized_keys", authorizedkeyscommand: "none", trustedusercakeys: "none", authorizedprincipalsfile: "none", authorizedkeyscommanduser: "none", authorizedprincipalscommand: "none", authorizedprincipalscommanduser: "none" },
    ca_keys: null,
    login: [{ account: "root", uid: 0, gid: 0, shell: "/bin/bash", key_files: [], principals: [], authorizedkeyscommand: "none", authorizedkeyscommanduser: "none", authorizedprincipalscommand: "none", authorizedprincipalscommanduser: "none", trustedusercakeys: "none", ca_keys: null }],
  },
  files: { groundnote_json: [], sshd: [{ path: "/etc/ssh/sshd_config", sha256: H("6") }], pam: [], sudoers: [], polkit: [], docker: [], preload: [], fuse: [], cron: [], reporter: [] },
  units: [],
  containers: [],
  stores: [{ path: "/var/lib/docker", owner: "root", mode: "0710" }],
  overlays_unguarded: [],
  snaps: [],
  docker_group: [],
  docker_socket: { owner: "root", group: "docker", mode: "0660" },
  special: [],
};

export function report(at: string): IntegrityReport {
  return { v: 1, at, values: REPORT_VALUES };
}
