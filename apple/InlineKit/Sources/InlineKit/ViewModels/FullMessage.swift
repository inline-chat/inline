import Combine
import GRDB
import Logger
import SwiftUI

public final class FullMessageViewModel: ObservableObject, @unchecked Sendable {
  var messageId: Int64
  var chatId: Int64
  @Published public private(set) var fullMessage: FullMessage?
  private var cancellable: AnyCancellable?
  private var db: AppDatabase

  public init(db: AppDatabase, messageId: Int64, chatId: Int64) {
    self.db = db
    self.messageId = messageId
    self.chatId = chatId

    fetchMessage(messageId, chatId: self.chatId)
  }

  public func fetchMessage(_ msgId: Int64, chatId: Int64) {
    messageId = msgId
    self.chatId = chatId
    let messageId = msgId
    db.warnIfInMemoryDatabaseForObservation("FullMessageViewModel.fullMessage")
    cancellable =
      ValueObservation
        // A declared region, fetched on a reader: the compose embed observes the message being replied to while
        // the reply is sent, and `tracking { }` refetched it on the writer inside each of the send's commits.
        .tracking(regions: FullMessageQuery.observedRegion) { db in
          try FullMessageQuery()
            .filter(Column("messageId") == messageId && Column("chatId") == chatId)
            .fetchOne(db)
        }
        .publisher(in: db.dbWriter, scheduling: .immediate)
        .sink(
          receiveCompletion: { Log.shared.error("Failed to get full message \($0)") },
          receiveValue: { [weak self] message in
            self?.fullMessage = message
          }
        )
  }
}
