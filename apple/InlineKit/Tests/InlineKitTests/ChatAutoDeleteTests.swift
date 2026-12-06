import Foundation
import GRDB
@testable import InlineKit
import InlineProtocol
import Testing

@Suite("Chat auto-delete")
struct ChatAutoDeleteTests {
  private let day = ChatAutoDelete.day

  @Test("labels, badge text and the service sentence")
  func wording() {
    #expect(ChatAutoDelete.label(day) == "1 day")
    #expect(ChatAutoDelete.label(7 * day) == "1 week")
    #expect(ChatAutoDelete.label(14 * day) == "2 weeks")
    #expect(ChatAutoDelete.label(30 * day) == "1 month")
    #expect(ChatAutoDelete.label(45 * day) == "45 days")
    #expect(ChatAutoDelete.shortLabel(day) == "1d")
    #expect(ChatAutoDelete.shortLabel(7 * day) == "1w")
    #expect(ChatAutoDelete.shortLabel(30 * day) == "1m")
    #expect(ChatAutoDelete.shortLabel(90 * day) == "90d")
    #expect(ChatAutoDelete.menuTitle(0) == "Off")
    #expect(ChatAutoDelete.serviceText(period: 7 * day) == "set messages to auto-delete after 1 week")
    #expect(ChatAutoDelete.serviceText(period: 0) == "turned off auto-delete")
  }

  @Test("turning it on or shortening it asks first; lengthening or turning it off does not")
  func confirmation() {
    #expect(ChatAutoDelete.needsConfirmation(from: nil, to: day))
    #expect(ChatAutoDelete.needsConfirmation(from: 30 * day, to: 7 * day))
    #expect(!ChatAutoDelete.needsConfirmation(from: 7 * day, to: 30 * day))
    #expect(!ChatAutoDelete.needsConfirmation(from: 7 * day, to: 0))
    #expect(!ChatAutoDelete.needsConfirmation(from: nil, to: 0))
  }

  @Test("a chat from the server carries its period; 0 or absent is off")
  func chatFromProtocol() {
    var proto = InlineProtocol.Chat()
    proto.id = 7
    proto.peerID = .with { $0.chat = .with { $0.chatID = 7 } }
    #expect(Chat(from: proto).autoDeletePeriod == nil)
    proto.autoDeletePeriod = Int32(7 * day)
    #expect(Chat(from: proto).autoDeletePeriod == 7 * day)
    proto.autoDeletePeriod = 0
    #expect(Chat(from: proto).autoDeletePeriod == nil)
  }

  @Test("a chat info update sets and clears the period and leaves it alone otherwise")
  func chatInfoUpdate() throws {
    let database = AppDatabase.empty()
    try database.dbWriter.write { db in
      try Chat(id: 9, date: Date(), type: .thread, title: "Retention", spaceId: nil).save(db)

      try InlineProtocol.UpdateChatInfo.with {
        $0.chatID = 9
        $0.autoDeletePeriod = Int32(day)
      }.apply(db)
      #expect(try Chat.fetchOne(db, id: 9)?.autoDeletePeriod == day)

      try InlineProtocol.UpdateChatInfo.with {
        $0.chatID = 9
        $0.title = "Renamed"
      }.apply(db)
      #expect(try Chat.fetchOne(db, id: 9)?.autoDeletePeriod == day)

      try InlineProtocol.UpdateChatInfo.with {
        $0.chatID = 9
        $0.autoDeletePeriod = 0
      }.apply(db)
      #expect(try Chat.fetchOne(db, id: 9)?.autoDeletePeriod == nil)
    }
  }

  @Test("the service message survives the local payload coding and reads as a sentence")
  func serviceMessage() throws {
    var service = MessageService()
    service.autoDelete = .with { $0.period = Int32(7 * day) }
    let decoded = try JSONDecoder().decode(MessageService.self, from: JSONEncoder().encode(service))
    #expect(decoded.autoDelete.period == Int32(7 * day))
    #expect(decoded.fallbackText == "Set messages to auto-delete after 1 week")

    var off = MessageService()
    off.autoDelete = .with { $0.period = 0 }
    #expect(off.fallbackText == "Turned off auto-delete")
  }
}
