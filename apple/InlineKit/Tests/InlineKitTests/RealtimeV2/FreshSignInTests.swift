@testable import Auth
import Foundation
import GRDB
@testable import InlineKit
import InlineProtocol
import RealtimeTestSupport
@testable import RealtimeV2
import Testing

@Suite("Signing in on a new device")
struct FreshSignInTests {
  private let chat = BucketKey.chat(10)

  private static func message(_ id: Int64) -> InlineProtocol.Message {
    .with {
      $0.id = id
      $0.chatID = 10
      $0.peerID.chat.chatID = 10
      $0.fromID = 2
      // Old enough not to notify anyone.
      $0.date = 1_700_000_000 + id
      $0.message = "Message \(id)"
    }
  }

  private static func written(_ id: Int64) -> InlineProtocol.Update.OneOf_Update {
    .newMessage(.with { $0.message = message(id) })
  }

  private static let chatList = InlineProtocol.GetChatsResult.with {
    $0.users = [
      .with { $0.id = 1; $0.firstName = "Me" },
      .with { $0.id = 2; $0.firstName = "Friend" },
    ]
    $0.chats = [.with {
      $0.id = 10
      $0.peerID.chat.chatID = 10
      $0.title = "Plans"
      $0.date = 1_700_000_000
      $0.seq = 2
      $0.lastMsgID = 2
    }]
    $0.dialogs = [.with {
      $0.peer.chat.chatID = 10
      $0.chatID = 10
    }]
    $0.messages = [FreshSignInTests.message(2)]
  }

  @Test("the chat list, what is written next and the positions end up in the database")
  func fillsDatabase() async throws {
    let database = AppDatabase.empty()
    let storage = GRDBSyncStorage(db: database)
    let auth = Auth.mocked(authenticated: true)
    let handle = auth.handle
    try #require(handle.userId() == 1)
    let engine = UpdatesEngine(
      database: database,
      authenticatedUserID: { 1 },
      validateAccountMutation: { try handle.validateAccountMutation($0) },
      applyUserSettings: { _, _, _ in },
      applyDeferredEffects: { _ in },
      enqueueCatchUpReloads: { _ in }
    )
    let server = TestServer(
      .v3, history: [.user: [.updateUserSettings(.init())], chat: [Self.written(1), Self.written(2)]]
    ) { call in
      switch call.method {
      case .getChats: .result(.getChats(Self.chatList))
      case .getMe: .result(.getMe(.with { $0.user = .with { $0.id = 1; $0.firstName = "Me" } }))
      case .getUserSettings: .result(.getUserSettings(.with { $0.userSettings = .init() }))
      default: nil
      }
    }
    let realtime = RealtimeV2(
      transport: server, auth: handle, applyUpdates: InlineApplyUpdates(engine: engine),
      syncStorage: storage, watchesDevice: false
    )

    let isSignedIn = await eventually { ((try? await storage.getState().lastSyncDate) ?? 0) > 0 }
    #expect(isSignedIn)
    // One is missed, and found when the next one comes.
    await server.write(chat, Self.written(3), push: false)
    await server.write(chat, Self.written(4))
    let isCaughtUp = await eventually { (try? await storage.getBucketState(for: chat).seq) == 4 }
    #expect(isCaughtUp)
    await realtime.prepareForTermination()

    #expect(try await storage.getBucketState(for: .user).seq == 1)
    #expect(await server.count(of: .getChats) == 1)
    let (savedChat, hasDialog, texts, names) = try await database.reader.read { db in
      (
        try InlineKit.Chat.fetchOne(db, id: 10),
        try InlineKit.Dialog.fetchOne(db, id: InlineKit.Dialog.getDialogId(peerThreadId: 10)) != nil,
        try InlineKit.Message.fetchAll(db).sorted { $0.messageId < $1.messageId }.map(\.text),
        try InlineKit.User.fetchAll(db).sorted { $0.id < $1.id }.map(\.firstName)
      )
    }
    #expect(savedChat?.title == "Plans")
    #expect(savedChat?.lastMsgId == 4)
    #expect(hasDialog)
    #expect(texts == ["Message 2", "Message 3", "Message 4"])
    #expect(names == ["Me", "Friend"])
  }
}
