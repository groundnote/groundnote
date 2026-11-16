/**
 * The lines of Debian 12's packaged /etc/ssh/sshd_config that set something, with a few of its comments and blank lines
 * (R5 of the review of the Match blocks): `X11Forwarding` is a keyword with a digit, so the reporter's grammar has to
 * pass it. Its one Include names /etc/ssh/sshd_config.d/*.conf.
 */
export const DEBIAN_SSHD_CONFIG = [
  "",
  "# This is the sshd server system-wide configuration file.  See",
  "# sshd_config(5) for more information.",
  "",
  "Include /etc/ssh/sshd_config.d/*.conf",
  "",
  "#Port 22",
  "#AuthorizedKeysFile\t.ssh/authorized_keys .ssh/authorized_keys2",
  "",
  "# Change to yes to enable challenge-response passwords (beware issues with",
  "# some PAM modules and threads)",
  "KbdInteractiveAuthentication no",
  "",
  "UsePAM yes",
  "",
  "X11Forwarding yes",
  "PrintMotd no",
  "",
  "# Allow client to pass locale environment variables",
  "AcceptEnv LANG LC_*",
  "",
  "# override default of no subsystems",
  "Subsystem\tsftp\t/usr/lib/openssh/sftp-server",
  "",
  "# Example of overriding settings on a per-user basis",
  "#Match User anoncvs",
  "#\tX11Forwarding no",
  "",
].join("\n");
