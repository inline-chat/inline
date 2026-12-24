import Foundation
import Security

public enum DatabaseKeyAvailability: Sendable, Equatable {
  case available(key: String)
  case locked
  case notFound
  case error(status: Int32)
}

public enum DatabaseKeyCreation: Sendable, Equatable {
  case created
  case alreadyExists
  case locked
  case error(status: Int32)
}

public enum DatabaseKeyStore {
  // Public so InlineKit can use the same key name if needed for diagnostics.
  public static let keychainKey = "dbKey_v1"

  public static func expectedKeychainAccount(mocked: Bool = false, namespace: String? = nil) -> String {
    "\(AuthKeychainConfig.keychainPrefix(mocked: mocked, namespace: namespace))\(keychainKey)"
  }

  public static func load(mocked: Bool = false, namespace: String? = nil) -> DatabaseKeyAvailability {
    if mocked {
      if let key = AuthKeychainConfig.mockGetString(keychainKey, namespace: namespace) {
        return .available(key: key)
      }
      return .notFound
    }

    let primary = AuthKeychainConfig.makePrimaryKeychain(mocked: mocked, namespace: namespace)
    let fallback = AuthKeychainConfig.makeFallbackKeychainIfNeeded(mocked: mocked, namespace: namespace)

    switch AuthKeychainConfig.readString(keychainKey, primary: primary, fallback: fallback) {
    case .success(let key, let usedFallback):
      if usedFallback, let fallback {
        // Migrate legacy macOS item (no access group) into the primary access group. Add-only: the primary read can
        // miss a key that is there, and writing over it could lose the database it opens. On a duplicate both stay.
        if primary.add(Data(key.utf8), forKey: keychainKey, withAccess: .accessibleAfterFirstUnlock) {
          _ = fallback.delete(keychainKey)
        }
      }
      return .available(key: key)

    case .interactionNotAllowed:
      return .locked

    case .notFound:
      return .notFound

    case .error(let status):
      return .error(status: status)
    }
  }

  public static func getOrCreate(mocked: Bool = false, namespace: String? = nil) -> DatabaseKeyAvailability {
    switch load(mocked: mocked, namespace: namespace) {
    case .available(let key):
      return .available(key: key)
    case .locked:
      return .locked
    case .error(let status):
      return .error(status: status)
    case .notFound:
      break
    }

    // Create new key if keychain is available.
    let primary = AuthKeychainConfig.makePrimaryKeychain(mocked: mocked, namespace: namespace)

    let key: String
    switch makeKey() {
    case .success(let value): key = value
    case .failure(let error): return .error(status: error.status)
    }

    if mocked {
      AuthKeychainConfig.mockSet(key, forKey: keychainKey, namespace: namespace)
      return .available(key: key)
    }

    // Add-only: the read can miss a key that is there, and replacing it would lose the database it opens.
    primary.add(Data(key.utf8), forKey: keychainKey, withAccess: .accessibleAfterFirstUnlock)
    // KeychainStore sets lastResultCode.
    let writeStatus = primary.lastResultCode
    if let result = availability(afterAdding: key, status: writeStatus, reload: {
      load(mocked: mocked, namespace: namespace)
    }) {
      return result
    }
    if writeStatus == errSecInteractionNotAllowed || writeStatus == errSecNotAvailable {
      return .locked
    }

    // Best-effort macOS fallback if the primary access-group isn't working.
    if let fallback = AuthKeychainConfig.makeFallbackKeychainIfNeeded(mocked: mocked, namespace: namespace) {
      // Add-only here too: a key the read missed in the fallback must not be written over.
      fallback.add(Data(key.utf8), forKey: keychainKey, withAccess: .accessibleAfterFirstUnlock)
      let fallbackStatus = fallback.lastResultCode
      if let result = availability(afterAdding: key, status: fallbackStatus, reload: {
        load(mocked: mocked, namespace: namespace)
      }) {
        return result
      }
      if fallbackStatus == errSecInteractionNotAllowed || fallbackStatus == errSecNotAvailable {
        return .locked
      }
      return .error(status: fallbackStatus)
    }

    return .error(status: writeStatus)
  }

  /// What adding a new key settles: the new key, or on a duplicate the key that is there. Nil when the add failed
  /// for another reason. A duplicate that still cannot be read is an error, never a replacement.
  static func availability(
    afterAdding key: String,
    status: OSStatus,
    reload: () -> DatabaseKeyAvailability
  ) -> DatabaseKeyAvailability? {
    switch status {
    case errSecSuccess:
      return .available(key: key)
    case errSecDuplicateItem:
      switch reload() {
      case let .available(existing): return .available(key: existing)
      case .locked: return .locked
      case .notFound: return .error(status: errSecDuplicateItem)
      case let .error(status): return .error(status: status)
      }
    default:
      return nil
    }
  }

  /// Creates a key only when there is none, and says so, where `getOrCreate` returns the key either way. Neither
  /// overwrites a key the last read failed to find.
  public static func createIfAbsent(mocked: Bool = false, namespace: String? = nil) -> DatabaseKeyCreation {
    let key: String
    switch makeKey() {
    case .success(let value): key = value
    case .failure(let error): return .error(status: error.status)
    }

    if mocked {
      guard AuthKeychainConfig.mockGetData(keychainKey, namespace: namespace) == nil else { return .alreadyExists }
      AuthKeychainConfig.mockSet(key, forKey: keychainKey, namespace: namespace)
      return .created
    }

    let primary = AuthKeychainConfig.makePrimaryKeychain(mocked: mocked, namespace: namespace)
    primary.add(Data(key.utf8), forKey: keychainKey, withAccess: .accessibleAfterFirstUnlock)
    return creation(for: primary.lastResultCode)
  }

  static func creation(for status: OSStatus) -> DatabaseKeyCreation {
    switch status {
    case errSecSuccess: .created
    case errSecDuplicateItem: .alreadyExists
    case errSecInteractionNotAllowed, errSecNotAvailable: .locked
    default: .error(status: status)
    }
  }

  private struct RandomKeyError: Error {
    let status: OSStatus
  }

  private static func makeKey() -> Result<String, RandomKeyError> {
    var bytes = [UInt8](repeating: 0, count: 32)
    let status = SecRandomCopyBytes(kSecRandomDefault, bytes.count, &bytes)
    guard status == errSecSuccess else { return .failure(RandomKeyError(status: status)) }
    return .success(Data(bytes).base64EncodedString())
  }

  public static func delete(mocked: Bool = false, namespace: String? = nil) {
    if mocked {
      AuthKeychainConfig.mockDelete(keychainKey, namespace: namespace)
      return
    }

    let primary = AuthKeychainConfig.makePrimaryKeychain(mocked: mocked, namespace: namespace)
    _ = primary.delete(keychainKey)
    if let fallback = AuthKeychainConfig.makeFallbackKeychainIfNeeded(mocked: mocked, namespace: namespace) {
      _ = fallback.delete(keychainKey)
    }
  }
}
