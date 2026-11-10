// Spike S3: can a Secure Enclave P-256 key-agreement key be created and used without user presence
// while the screen is locked? age-plugin-se 0.2.1 uses kSecAttrAccessibleWhenUnlockedThisDeviceOnly
// (Sources/Plugin.swift:43-44); this checks both protection classes side by side.
// Usage: swift s3-after-first-unlock.swift
import CryptoKit
import Foundation
import Security

func attempt(_ name: String, _ protection: CFString) {
  var error: Unmanaged<CFError>?
  guard let access = SecAccessControlCreateWithFlags(nil, protection, [.privateKeyUsage], &error) else {
    print("\(name): access control failed: \(error!.takeRetainedValue())")
    return
  }
  do {
    let key = try SecureEnclave.P256.KeyAgreement.PrivateKey(accessControl: access)
    let peer = P256.KeyAgreement.PrivateKey()
    let shared = try key.sharedSecretFromKeyAgreement(with: peer.publicKey)
    let reference = try peer.sharedSecretFromKeyAgreement(with: key.publicKey)
    let reloaded = try SecureEnclave.P256.KeyAgreement.PrivateKey(dataRepresentation: key.dataRepresentation)
    let again = try reloaded.sharedSecretFromKeyAgreement(with: peer.publicKey)
    print("\(name): create ok, agree ok, match=\(shared == reference), reload match=\(again == reference)")
  } catch {
    print("\(name): \(error)")
  }
}

print("secure enclave available: \(SecureEnclave.isAvailable)")
attempt("when-unlocked", kSecAttrAccessibleWhenUnlockedThisDeviceOnly)
attempt("after-first-unlock", kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly)
