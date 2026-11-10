# Crypto spike for sealed entries (PR 1 of `docs/proposals/sealed-vault.md` §17)

Not shipped: nothing under `src/` imports this directory. Every value used is invented. Runs on
2026-11-10 with `age` 1.3.2, `age-plugin-se` 0.2.1 (Homebrew) and the pinned `age-encryption` 0.3.1
(typage), on a MacBook Pro (M5 Pro, macOS 27.2) and the Mac mini (macOS 27.2, screen locked, reached
over SSH and over a tmux server started in the login session).

| Spike | Question | Result |
|---|---|---|
| S2b (interop) | typage's `TagRecipient` and `age-plugin-se` agree on the `p256tag` stanza | **works.** `encrypt.ts` (typage) to an `age1tag1…` recipient of an `age-plugin-se` key, `age -d -i <identity>` with the plugin returns the plaintext; also with a second X25519 recipient in the same file. Encryption needs no plugin: `age -r age1tag1…` 1.3.2 encrypts natively |
| S2b (Touch ID) | prompt text, denial, timeout, trigger by another process of the same user | **measured 2026-11-10 12:26 UTC** (`touchid-s2b-s5.sh`, operator at the sensor). The prompt is the plugin's generic text ("age-plugin-se muss eine Authentifizierung durchführen …"), nothing about the file or the operation. A background process of the same user gets the same generic prompt, so only a dedicated holder user keeps other processes out (A16). Denial and timeout steps returned exit 0; with the reuse run below they are explained by a touch with a resting finger, not by a skipped check |
| S2b (other macOS user) | a process of another macOS user, identity file owned by a dedicated holder user | **open:** needs a second macOS user (root step, file for `root/lauf.sh`) |
| S3 | always-on holder: `age-plugin-se keygen --access-control=none` usable unattended | **does not work as shipped.** The plugin creates every key with `kSecAttrAccessibleWhenUnlockedThisDeviceOnly` (`Sources/Plugin.swift:43-44` at v0.2.1); on the locked Mini `keygen` fails with `OSStatus -25308` (`errSecInteractionNotAllowed`, `AKSError=-536870174`) over SSH and in the login session's tmux alike |
| S3 (variant) | the same key with `kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly` and no user presence | **works.** `s3-after-first-unlock.swift` on the locked Mini: `when-unlocked` fails with -25308, `after-first-unlock` creates, agrees and reloads. `s3-keygen.swift` writes that key in the plugin's identity encoding (Bech32 `AGE-PLUGIN-SE-1…` over `dataRepresentation`); the **stock** plugin then decrypts on the locked Mini over SSH, for a file from `age -r` and one from typage |
| S3 (export) | a copied identity file is useless elsewhere | **confirmed.** The Mini's identity file on the MacBook: `CryptoTokenKit error -10`, `no identity matched` |
| S3 (reboot) | key usable after reboot and the first login | **open, prepared** (`s3-neustart.sh vorher|nachher`; operator's go given for later). The Mini has FileVault on and no automatic login, so after every reboot it is offline, SSH included, until a person enters the password at the machine: the always-on holder is down until then |
| S5 | one Touch ID per batch | **one prompt per file, no reuse window** (`touchid-reuse.sh`, 2026-11-10 12:37 UTC). Baseline without Touch ID protection: 0.04–0.08 s per decryption; every successful decryption of a `current-biometry` key took 0.58–81 s, at least 15 times the baseline, across gaps of 0–120 s and a second key. Two decryptions after 30 s and 60 s gaps failed at once (exit 1, 0.04 s, no prompt; error text not captured): fail-closed, cause open. `age` runs the plugin once per file with a fresh `LAContext` (`Sources/Crypto.swift:81`; maintainer in upstream issue #19: "stateless") |

## Consequences for the proposal

- **Always-on holder key form (4.2):** a Secure Enclave P-256 key with `AfterFirstUnlockThisDeviceOnly`
  and no user presence, `tag` recipient, made by a small key generator of our own (`s3-keygen.swift`, about
  60 lines) and **used by the stock `age-plugin-se`**. No own decryption code. The X25519 file fallback is
  not needed on the Mini. Residual: the key is usable by every process of the holder user after the first
  unlock, the same as the file fallback minus copying; an upstream option in `age-plugin-se` would replace
  the generator.
- **Interactive holder (operator decision 2026-11-10):** the stock `age-plugin-se` with a `current-biometry`
  `tag` key, called by a dedicated holder user, one Touch ID per blob, no own app. Batch reuse is not
  possible with the plugin and not needed. The holder journals exit code and error text of every decryption
  (no values) and shows a clear "try again" message on an immediate failure, so the unexplained fast
  failures above get their error text in operation.
- **Open:** S2b with another macOS user (needs the holder user, a root step, with PR 6) and the S3 reboot.

## Files

| File | What |
|---|---|
| `encrypt.ts` | encrypt with typage like the host (one or more recipients) |
| `s3-after-first-unlock.swift` | both protection classes side by side on one machine |
| `s3-keygen.swift` | always-on holder key in `age-plugin-se` identity encoding, after-first-unlock |
| `touchid-s2b-s5.sh` | the Touch ID run on the MacBook: prompt text, batch count, denial, timeout, background process |
| `touchid-reuse.sh` | reuse measurement: decryption times over gaps of 0–120 s and with a second key |
| `touchid-confirm.sh` | optional confirmation run with a yes/no per prompt and the error text (not run) |
| `s3-neustart.sh` | reboot probe of the always-on holder key on the Mini, `vorher` and `nachher` |
