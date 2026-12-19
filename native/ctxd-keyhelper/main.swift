import Foundation
import LocalAuthentication
import Security

let service = "dev.ctxd.sealed-pool"

func fail(_ message: String) -> Never {
    FileHandle.standardError.write(Data((message + "\n").utf8))
    exit(1)
}

guard CommandLine.arguments.count == 3 else { fail("usage: ctxd-keyhelper create|get|remove|store <pool-id> (store reads a base64 32-byte key on stdin)") }
let action = CommandLine.arguments[1]
let account = CommandLine.arguments[2]
guard account.range(of: "^[A-Za-z0-9_-]+(\\.rekey-pending)?$", options: .regularExpression) != nil else { fail("invalid pool id") }

func userPresenceAccess() -> SecAccessControl {
    var error: Unmanaged<CFError>?
    guard let access = SecAccessControlCreateWithFlags(nil, kSecAttrAccessibleWhenUnlockedThisDeviceOnly, .userPresence, &error) else {
        fail("access control creation failed")
    }
    return access
}

let base: [String: Any] = [
    kSecClass as String: kSecClassGenericPassword,
    kSecAttrService as String: service,
    kSecAttrAccount as String: account,
]

switch action {
case "create":
    var bytes = Data(count: 32)
    let status = bytes.withUnsafeMutableBytes { SecRandomCopyBytes(kSecRandomDefault, 32, $0.baseAddress!) }
    guard status == errSecSuccess else { fail("random key generation failed: \(status)") }
    var query = base
    query[kSecValueData as String] = bytes
    query[kSecAttrAccessControl as String] = userPresenceAccess()
    let add = SecItemAdd(query as CFDictionary, nil)
    guard add == errSecSuccess || add == errSecDuplicateItem else { fail("key creation failed: \(add)") }
    if add == errSecDuplicateItem {
        var get = base
        get[kSecReturnData as String] = true
        get[kSecUseOperationPrompt as String] = "Unlock sealed ctxd pool"
        var result: CFTypeRef?
        guard SecItemCopyMatching(get as CFDictionary, &result) == errSecSuccess, let existing = result as? Data else { fail("existing key could not be read") }
        bytes = existing
    }
    print(bytes.base64EncodedString())
case "get":
    var query = base
    query[kSecReturnData as String] = true
    query[kSecUseOperationPrompt as String] = "Unlock sealed ctxd pool"
    var result: CFTypeRef?
    let status = SecItemCopyMatching(query as CFDictionary, &result)
    guard status == errSecSuccess, let data = result as? Data else { fail("key lookup failed: \(status)") }
    print(data.base64EncodedString())
case "remove":
    let status = SecItemDelete(base as CFDictionary)
    guard status == errSecSuccess || status == errSecItemNotFound else { fail("key removal failed: \(status)") }
case "store":
    // The key arrives on stdin, never argv, so other processes cannot read it with ps.
    let input = FileHandle.standardInput.readDataToEndOfFile()
    guard let text = String(data: input, encoding: .utf8),
          let key = Data(base64Encoded: text.trimmingCharacters(in: .whitespacesAndNewlines)),
          key.count == 32 else { fail("store expects a base64 32-byte key on stdin") }
    // Every write gets a fresh item with user-presence access control. A duplicate is deleted and
    // re-added, never updated in place: access control is set only at add time, so updating a
    // pre-existing item would keep whatever protection it had, including none. If another item
    // appears between the delete and the re-add, the re-add fails and store fails closed.
    // Deleting here strands nothing: rekey keeps its staging copy until this succeeds, and an
    // enroll's transferred key supersedes the one it replaces.
    var query = base
    query[kSecValueData as String] = key
    query[kSecAttrAccessControl as String] = userPresenceAccess()
    var add = SecItemAdd(query as CFDictionary, nil)
    if add == errSecDuplicateItem {
        let del = SecItemDelete(base as CFDictionary)
        guard del == errSecSuccess || del == errSecItemNotFound else { fail("existing key removal failed: \(del)") }
        add = SecItemAdd(query as CFDictionary, nil)
    }
    guard add == errSecSuccess else { fail("key store failed: \(add)") }
default:
    fail("unknown action")
}
