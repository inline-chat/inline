import Foundation
import GRDB
import Logger

/// Reports chats a commit removed for good: their `chat` row was deleted and the same transaction
/// did not insert it again.
///
/// Every local removal path ends in that row delete (deleting or leaving a thread, losing access to
/// it, a space removal and its cascade, clearing the database), so this one observer covers them all,
/// including paths added later, without each one posting its own notice.
///
/// `AppDatabase` attaches it to every writer it uses. Nothing is reported until a handler is set.
public final class RemovedChatsFeed: @unchecked Sendable {
  /// Receives the removed chat ids, ascending, on the writer's queue right after the commit. It must
  /// return quickly and must not write to the database.
  public typealias Handler = @Sendable ([Int64]) -> Void

  private let lock = NSLock()
  private var handler: Handler?
  /// The writer holds observers weakly with `.observerLifetime`; this keeps the current one alive.
  private var observer: Observer?

  public init() {}

  /// Sets the receiver of removed chat ids; nil stops delivery.
  public func setHandler(_ handler: Handler?) {
    lock.withLock { self.handler = handler }
  }

  func observe(_ writer: any DatabaseWriter) {
    let next = Observer(feed: self)
    writer.add(transactionObserver: next, extent: .observerLifetime)
    lock.withLock { observer = next }
  }

  fileprivate var currentHandler: Handler? {
    lock.withLock { handler }
  }

  private final class Observer: TransactionObserver {
    weak var feed: RemovedChatsFeed?
    // Writer-queue state, touched only from TransactionObserver callbacks.
    private var deletedIDs = Set<Int64>()

    init(feed: RemovedChatsFeed) {
      self.feed = feed
    }

    func observes(eventsOfKind eventKind: DatabaseEventKind) -> Bool {
      if case let .delete(tableName) = eventKind {
        return tableName == Chat.databaseTableName
      }
      return false
    }

    func databaseDidChange(with event: DatabaseEvent) {
      // `chat.id` is the table's INTEGER PRIMARY KEY, so the rowid is the chat id.
      deletedIDs.insert(event.rowID)
    }

    func databaseDidRollback(_: Database) {
      deletedIDs.removeAll()
    }

    func databaseDidCommit(_ db: Database) {
      guard !deletedIDs.isEmpty else { return }
      let candidates = deletedIDs
      deletedIDs.removeAll()
      guard let handler = feed?.currentHandler else { return }

      let removed: [Int64]
      do {
        let surviving = try Set(Int64.fetchAll(
          db.cachedStatement(sql: "SELECT id FROM chat WHERE id IN (SELECT value FROM json_each(?))"),
          arguments: [Self.jsonArray(candidates)]
        ))
        removed = candidates.subtracting(surviving).sorted()
      } catch {
        Log.shared.error("Failed to resolve removed chats", error: error)
        return
      }
      guard !removed.isEmpty else { return }
      handler(removed)
    }

    private static func jsonArray(_ values: Set<Int64>) -> String {
      "[" + values.map(String.init).joined(separator: ",") + "]"
    }
  }
}
