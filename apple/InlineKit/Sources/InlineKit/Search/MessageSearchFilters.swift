import Foundation
import GRDB
import InlineProtocol

/// What a message search is narrowed to, besides its words. The account-wide search and this device's
/// index apply the same ones.
public struct MessageSearchFilters: Sendable, Hashable {
  public enum Kind: String, Sendable, Hashable, CaseIterable {
    case photos, videos, files, links
  }

  public var peer: Peer?
  public var fromUserId: Int64?
  public var kind: Kind?
  /// The earliest date, inclusive.
  public var since: Date?
  /// The first date left out.
  public var before: Date?

  public init(
    peer: Peer? = nil, fromUserId: Int64? = nil, kind: Kind? = nil, since: Date? = nil, before: Date? = nil
  ) {
    self.peer = peer
    self.fromUserId = fromUserId
    self.kind = kind
    self.since = since
    self.before = before
  }

  public var isEmpty: Bool { self == MessageSearchFilters() }

  /// Adds these to a request for the account-wide search.
  func apply(to input: inout InlineProtocol.SearchMessagesGlobalInput) {
    if let peer { input.peerID = peer.toInputPeer() }
    if let fromUserId { input.fromUserID = fromUserId }
    switch kind {
      case .photos: input.filter = .filterPhotos
      case .videos: input.filter = .filterVideos
      case .files: input.filter = .filterDocuments
      case .links: input.filter = .filterLinks
      case nil: break
    }
    // The server takes whole seconds and includes both ends.
    if let since { input.minDate = Int64(since.timeIntervalSince1970.rounded(.up)) }
    if let before { input.maxDate = Int64(before.timeIntervalSince1970.rounded(.up)) - 1 }
  }

  /// SQL conditions on the `message` table.
  func conditions() -> (sql: [String], arguments: StatementArguments) {
    var sql: [String] = []
    var arguments = StatementArguments()
    switch peer {
      case let .thread(id):
        sql.append("message.peerThreadId = ?")
        arguments += [id]
      case let .user(id):
        sql.append("message.peerUserId = ?")
        arguments += [id]
      case nil: break
    }
    if let fromUserId {
      sql.append("message.fromId = ?")
      arguments += [fromUserId]
    }
    switch kind {
      case .photos: sql.append("message.photoId IS NOT NULL")
      case .videos: sql.append("message.videoId IS NOT NULL")
      case .files: sql.append("message.documentId IS NOT NULL")
      case .links: sql.append("message.hasLink = 1")
      case nil: break
    }
    if let since {
      sql.append("message.date >= ?")
      arguments += [since]
    }
    if let before {
      sql.append("message.date < ?")
      arguments += [before]
    }
    return (sql, arguments)
  }
}
