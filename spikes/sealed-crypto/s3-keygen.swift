// Spike S3: make an always-on holder key that the stock age-plugin-se can use on a locked Mac.
// Same identity encoding as age-plugin-se 0.2.1 (Bech32, HRP "AGE-PLUGIN-SE-", the key's
// dataRepresentation), but the key is created with kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
// and no user presence, so decryption keeps working while the screen is locked.
// Usage: swift s3-keygen.swift <identity-file>   (file is written with mode 0600, never printed)
import CryptoKit
import Foundation
import Security

let charset = Array("qpzry9x8gf2tvdw0s3jn54khce6mua7l")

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

guard CommandLine.arguments.count == 2 else {
  FileHandle.standardError.write("usage: s3-keygen.swift <identity-file>\n".data(using: .utf8)!)
  exit(2)
}
var error: Unmanaged<CFError>?
guard
  let access = SecAccessControlCreateWithFlags(
    nil, kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly, [.privateKeyUsage], &error)
else {
  FileHandle.standardError.write("access control failed\n".data(using: .utf8)!)
  exit(1)
}
let key = try SecureEnclave.P256.KeyAgreement.PrivateKey(accessControl: access)
let identity = bech32(hrp: "age-plugin-se-", data: key.dataRepresentation).uppercased()
let created = ISO8601DateFormatter().string(from: Date())
let text = "# created: \(created)\n# access control: none, after first unlock (spike S3)\n\(identity)\n"
let path = CommandLine.arguments[1]
guard FileManager.default.createFile(atPath: path, contents: text.data(using: .utf8), attributes: [.posixPermissions: 0o600]) else {
  FileHandle.standardError.write("cannot write \(path)\n".data(using: .utf8)!)
  exit(1)
}
print("identity written to \(path)")
