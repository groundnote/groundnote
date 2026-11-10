# Crypto spike for sealed entries (PR 1 of `docs/proposals/sealed-vault.md` §17)

Not shipped: nothing under `src/` imports this directory. Every value used is invented. Runs on
2026-11-10 with `age` 1.3.2, `age-plugin-se` 0.2.1 (Homebrew) and the pinned `age-encryption` 0.3.1
(typage), on a MacBook Pro (M5 Pro, macOS 27.2) and the Mac mini (macOS 27.2, screen locked, reached
over SSH and over a tmux server started in the login session).

| Spike | Question | Result |
|---|---|---|
| S2b (interop) | typage's `TagRecipient` and `age-plugin-se` agree on the `p256tag` stanza | **works.** `encrypt.ts` (typage) to an `age1tag1…` recipient of an `age-plugin-se` key, `age -d -i <identity>` with the plugin returns the plaintext; also with a second X25519 recipient in the same file (`touchid-s2b-s5.sh`). Encryption needs no plugin: `age -r age1tag1…` 1.3.2 encrypts natively |
| S2b (Touch ID) | prompt text, denial, timeout, trigger by another process of the same user | **open:** needs a person at the sensor, `touchid-s2b-s5.sh` (one command, about 3 minutes); results go below |
| S2b (other macOS user) | a process of another macOS user, identity file owned by a dedicated holder user | **open:** needs a second macOS user (root step, file for `root/lauf.sh`) |
| S3 | always-on holder: `age-plugin-se keygen --access-control=none` usable unattended | **does not work as shipped.** The plugin creates every key with `kSecAttrAccessibleWhenUnlockedThisDeviceOnly` (`Sources/Plugin.swift:43-44` at v0.2.1); on the locked Mini `keygen` fails with `OSStatus -25308` (`errSecInteractionNotAllowed`, `AKSError=-536870174`) over SSH and in the login session's tmux alike |
| S3 (variant) | the same key with `kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly` and no user presence | **works.** `s3-after-first-unlock.swift` on the locked Mini: `when-unlocked` fails with -25308, `after-first-unlock` creates, agrees and reloads. `s3-keygen.swift` writes that key in the plugin's identity encoding (Bech32 `AGE-PLUGIN-SE-1…` over `dataRepresentation`); the **stock** plugin then decrypts on the locked Mini over SSH, for a file from `age -r` and one from typage |
| S3 (export) | a copied identity file is useless elsewhere | **confirmed.** The Mini's identity file on the MacBook: `CryptoTokenKit error -10`, `no identity matched` |
| S3 (reboot) | key usable after reboot and the first login | **open:** "after first unlock" needs the user's first unlock after boot (FileVault). Whether the Mini logs in by itself after a reboot, and the test, need the operator's go (a reboot of a shared machine) |
| S5 | one Touch ID per batch | **open, expected: one prompt per file.** `age` runs the plugin once per file, and the plugin makes a fresh `LAContext` per process without a reuse duration (`Sources/Crypto.swift:81`); `touchid-s2b-s5.sh` counts it |

## Consequences for the proposal

- **Always-on holder key form (4.2):** a Secure Enclave P-256 key with `AfterFirstUnlockThisDeviceOnly`
  and no user presence, `tag` recipient, made by a small key generator of our own (`s3-keygen.swift`, about
  60 lines) and **used by the stock `age-plugin-se`**. No own decryption code. The X25519 file fallback is
  not needed on the Mini. Residual: the key is usable by every process of the holder user after the first
  unlock, the same as the file fallback minus copying; an upstream option in `age-plugin-se` would replace
  the generator.
- **Interactive holder:** S2b's interop half holds, so PR 6 can build on `age -d` with the plugin. The
  decision "existing tool or own companion" waits for the Touch ID run (prompt text, other processes).
- **S5:** if one prompt per file is confirmed, a batch of `strict` full verifications costs one Touch ID per
  blob with the stock plugin; batch reuse needs either an own companion with one `LAContext` and
  `touchIDAuthenticationAllowableReuseDuration`, or the operator accepts one touch per blob.

## Files

| File | What |
|---|---|
| `encrypt.ts` | encrypt with typage like the host (one or more recipients) |
| `s3-after-first-unlock.swift` | both protection classes side by side on one machine |
| `s3-keygen.swift` | always-on holder key in `age-plugin-se` identity encoding, after-first-unlock |
| `touchid-s2b-s5.sh` | the Touch ID run on the MacBook: prompt text, batch count, denial, timeout, background process |
