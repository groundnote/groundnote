// The always-on holder's key (docs/architecture.md §16.5, E-019): a Secure Enclave P-256 key-agreement key with
// kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly and no user presence, so the stock age-plugin-se decrypts with it
// while the screen is locked. `age-plugin-se keygen` makes every key "when unlocked" (Sources/Plugin.swift:44 at
// v0.2.1) and fails on a locked machine with OSStatus -25308 (spike S3). Decryption stays with the stock plugin.
//
// Usage, as the holder user, on the holder's machine:
//   swift groundnote-holder-keygen.swift <identity-file>
// Writes the identity in age-plugin-se's encoding (Bech32, HRP "AGE-PLUGIN-SE-", the key's dataRepresentation) to a
// new file of mode 0600 and prints only the recipient `age1tag1…` (p256tag, the compressed public point). The file is
// never overwritten and never printed; the key in it works on this Mac's Secure Enclave only.
import CryptoKit
import Foundation
import Security

let charset = Array("qpzry9x8gf2tvdw0s3jn54khce6mua7l")

func fail(_ message: String, code: Int32 = 1) -> Never {
  FileHandle.standardError.write("groundnote-holder-keygen: \(message)\n".data(using: .utf8)!)
  exit(code)
}

func polymod(_ values: [UInt8]) -> UInt32 {
  let generator: [UInt32] = [0x3b6a_57b2, 0x2650_8e6d, 0x1ea1_19fa, 0x3d42_33dd, 0x2a14_62b3]
  var chk: UInt32 = 1
  for value in values {
    let top = chk >> 25
    chk = (chk & 0x1ff_ffff) << 5 ^ UInt32(value)
    for i in 0..<5 where (top >> UInt32(i)) & 1 == 1 { chk ^= generator[i] }
  }
  return chk
}

/// Plain Bech32 (BIP 173) in lower case, as age writes recipients and age-plugin-se identities before upper-casing.
func bech32(hrp: String, data: Data) -> String {
  var values: [UInt8] = []
  var acc = 0
  var bits = 0
  for byte in data {
    acc = (acc << 8) | Int(byte)
    bits += 8
    while bits >= 5 {
      bits -= 5
      values.append(UInt8((acc >> bits) & 31))
    }
  }
  if bits > 0 { values.append(UInt8((acc << (5 - bits)) & 31)) }
  let hrpBytes = Array(hrp.utf8)
  let expanded = hrpBytes.map { $0 >> 5 } + [0] + hrpBytes.map { $0 & 31 }
  let mod = polymod(expanded + values + [0, 0, 0, 0, 0, 0]) ^ 1
  let checksum = (0..<6).map { UInt8((mod >> UInt32(5 * (5 - $0))) & 31) }
  return hrp + "1" + String((values + checksum).map { charset[Int($0)] })
}

/// The key agrees with a throw-away key the same way after a reload from its dataRepresentation, so the file written
/// below holds a key the Secure Enclave can use now, without a person, as the plugin will.
func usable(_ key: SecureEnclave.P256.KeyAgreement.PrivateKey) -> Bool {
  do {
    let other = P256.KeyAgreement.PrivateKey()
    let ours = try key.sharedSecretFromKeyAgreement(with: other.publicKey)
    let theirs = try other.sharedSecretFromKeyAgreement(with: key.publicKey)
    let reloaded = try SecureEnclave.P256.KeyAgreement.PrivateKey(dataRepresentation: key.dataRepresentation)
    let again = try reloaded.sharedSecretFromKeyAgreement(with: other.publicKey)
    return ours == theirs && ours == again
  } catch {
    return false
  }
}

guard CommandLine.arguments.count == 2 else { fail("usage: groundnote-holder-keygen <identity-file>", code: 2) }
let path = CommandLine.arguments[1]
guard path.hasPrefix("/") else { fail("the identity file must be an absolute path", code: 2) }
guard SecureEnclave.isAvailable else { fail("this Mac has no Secure Enclave") }

var accessError: Unmanaged<CFError>?
guard
  let access = SecAccessControlCreateWithFlags(
    nil, kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly, [.privateKeyUsage], &accessError)
else { fail("access control: \(accessError.map { "\($0.takeRetainedValue())" } ?? "no error given")") }

let key: SecureEnclave.P256.KeyAgreement.PrivateKey
do {
  key = try SecureEnclave.P256.KeyAgreement.PrivateKey(accessControl: access)
} catch {
  fail("the Secure Enclave made no key: \(error)")
}
guard usable(key) else { fail("the new key does not agree after a reload; nothing written") }

let recipient = bech32(hrp: "age1tag", data: key.publicKey.compressedRepresentation)
let identity = bech32(hrp: "age-plugin-se-", data: key.dataRepresentation).uppercased()
let created = ISO8601DateFormatter().string(from: Date())
let text = "# created: \(created)\n# access control: none, after first unlock (groundnote-holder-keygen)\n# recipient: \(recipient)\n\(identity)\n"

// O_EXCL: an existing identity is never replaced, since a chain may name it; O_NOFOLLOW: no symlink is written through.
let fd = open(path, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC, 0o600)
guard fd >= 0 else { fail("cannot create \(path): \(String(cString: strerror(errno)))") }
let handle = FileHandle(fileDescriptor: fd, closeOnDealloc: true)
do {
  guard fchmod(fd, 0o600) == 0 else { throw POSIXError(POSIXErrorCode(rawValue: errno) ?? .EPERM) }
  try handle.write(contentsOf: text.data(using: .utf8)!)
  try handle.synchronize()
  try handle.close()
} catch {
  // The file is this run's own (O_EXCL), so a half-written one goes; the key lives in it alone.
  unlink(path)
  fail("cannot write \(path): \(error)")
}
print(recipient)
