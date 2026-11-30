import Foundation
import Auth
import InlineKit
import Logger

@MainActor
final class LinearIntegrationService {
  static let shared = LinearIntegrationService()

  private let log = Log.scoped("LinearIntegrationService")
  private var cache: [Int64: Bool] = [:]
  private var anySpaceCache: Bool?
  private var inflight: Set<Int64> = []
  private var anySpaceInflight = false
  /// The account the cached answers belong to; another account starts empty.
  private var cacheUserId: Int64?

  private init() {}

  func isConnected(spaceId: Int64) -> Bool? {
    resetIfAccountChanged()
    return cache[spaceId]
  }

  func isConnectedAnySpace() -> Bool? {
    resetIfAccountChanged()
    return anySpaceCache
  }

  private func resetIfAccountChanged() {
    let userId = Auth.shared.getCurrentUserId()
    guard userId != cacheUserId else { return }
    cache.removeAll()
    anySpaceCache = nil
    cacheUserId = userId
  }

  func refresh(spaceId: Int64) {
    guard !inflight.contains(spaceId) else { return }
    inflight.insert(spaceId)

    resetIfAccountChanged()
    let userId = cacheUserId
    Task {
      defer { Task { @MainActor in self.inflight.remove(spaceId) } }
      do {
        let integrations = try await InlineRPCClient.shared.integrations(
          userID: userId ?? 0,
          spaceID: spaceId
        )
        await MainActor.run {
          // An answer for an account that has since signed out is dropped.
          guard self.cacheUserId == userId else { return }
          self.cache[spaceId] = integrations.hasLinearConnected
        }
      } catch {
        // Not cached: the next menu asks again instead of hiding Linear for the session.
        log.error("Failed to refresh Linear integration status", error: error)
      }
    }
  }

  func refreshAnySpace() {
    guard !anySpaceInflight else { return }
    anySpaceInflight = true

    resetIfAccountChanged()
    let userId = cacheUserId
    Task {
      defer { Task { @MainActor in self.anySpaceInflight = false } }
      do {
        let integrations = try await InlineRPCClient.shared.integrations(
          userID: userId ?? 0,
          spaceID: nil
        )
        let hasLinearSpaces = integrations.linearSpaces?.isEmpty == false
        await MainActor.run {
          guard self.cacheUserId == userId else { return }
          self.anySpaceCache = hasLinearSpaces
        }
      } catch {
        log.error("Failed to refresh Linear integration status (any space)", error: error)
      }
    }
  }

  func invalidate(spaceId: Int64) {
    cache.removeValue(forKey: spaceId)
  }
}
