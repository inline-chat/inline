import Foundation
import InlineProtocol

public struct SyncState: Sendable {
  public let lastSyncDate: Int64

  public init(lastSyncDate: Int64) {
    self.lastSyncDate = lastSyncDate
  }
}

public struct BucketState: Equatable, Sendable {
  public let date: Int64
  public let seq: Int64

  public init(date: Int64, seq: Int64) {
    self.date = date
    self.seq = seq
  }
}

public enum BucketKey: Sendable, Hashable {
  case space(id: Int64)
  case chat(peer: InlineProtocol.Peer)
  case user

  public func getEntityId() -> Int64 {
    switch self {
      case let .space(id):
        id

      case let .chat(peer):
        switch peer.type {
          case let .chat(value):
            -1 * value.chatID
          case let .user(value):
            value.userID
          default:
            fatalError("Invalid peer type")
        }

      // there is only one user and that's ours
      case .user:
        0
    }
  }

  /// In sync with backend
  public func getBucket() -> Int {
    switch self {
      case .chat:
        1
      case .user:
        2
      case .space:
        3
    }
  }

  public func toProtocolBucket() -> InlineProtocol.UpdateBucket {
    switch self {
      case let .chat(peer):
        InlineProtocol.UpdateBucket.with { $0.chat = .with { $0.peerID = peer.toInputPeer() } }
      case let .space(id):
        InlineProtocol.UpdateBucket.with { $0.space = .with { $0.spaceID = id } }
      case .user:
        InlineProtocol.UpdateBucket.with { $0.user = .init() }
    }
  }
}

/// A DM's chat and the user it is with. Its updates may name either.
public struct DirectChat: Sendable {
  public let chatID: Int64
  public let userID: Int64

  public init(chatID: Int64, userID: Int64) {
    self.chatID = chatID
    self.userID = userID
  }
}

/// The chats and spaces on the account's list.
public struct AccountCatalog: Equatable, Sendable {
  public var dialogIDs: Set<Int64>
  public var spaceIDs: Set<Int64>

  public init(dialogIDs: Set<Int64> = [], spaceIDs: Set<Int64> = []) {
    self.dialogIDs = dialogIDs
    self.spaceIDs = spaceIDs
  }
}

/// Where sync left off. A read throws when the answer cannot be had right now, which is not the
/// same as there being none.
public protocol SyncStorage: Sendable {
  func getState() async throws -> SyncState
  @discardableResult
  func setState(_ state: SyncState) async -> Bool

  /// Every bucket's position.
  func getBucketStates() async throws -> [BucketKey: BucketState]
  func getBucketState(for key: BucketKey) async throws -> BucketState
  @discardableResult
  func setBucketState(for key: BucketKey, state: BucketState) async -> Bool

  func getDirectChats() async throws -> [DirectChat]

  /// Counts the changes that make an earlier read of this chat's history unusable.
  func getHistoryRevision(for key: BucketKey) async throws -> Int64
  /// Counts removals of chats and spaces.
  func getRemovalRevision() async throws -> Int64
  /// What is on the account's list here now, less what the server does not know yet.
  func getAccountCatalog() async throws -> AccountCatalog

  /// Forgets every position.
  @discardableResult
  func clearSyncState() async -> Bool
}

public extension SyncStorage {
  func getBucketStates() async throws -> [BucketKey: BucketState] {
    let user = try await getBucketState(for: .user)
    return user.seq > 0 ? [.user: user] : [:]
  }

  func getDirectChats() async throws -> [DirectChat] { [] }
  func getHistoryRevision(for _: BucketKey) async throws -> Int64 { 0 }
  func getRemovalRevision() async throws -> Int64 { 0 }
  func getAccountCatalog() async throws -> AccountCatalog { AccountCatalog() }
}
