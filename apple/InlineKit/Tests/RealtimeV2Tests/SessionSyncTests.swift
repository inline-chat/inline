import Foundation
import InlineProtocol
import RealtimeTestSupport
@testable import RealtimeV2
import Synchronization
import Testing

@Suite("Sync in a session")
struct SessionSyncTests {
  private let chat = BucketKey.chat(10)

  private func messages(_ count: Int64) -> [BucketKey: [Update.OneOf_Update]] {
    [chat: (1 ... count).map { .message($0, in: 10) }]
  }

  private func write(_ server: TestServer, _ count: Int, push: Bool = false) async {
    let from = await server.updates[chat]?.count ?? 0
    for id in from + 1 ... from + count {
      await server.write(chat, .message(Int64(id), in: 10), push: push)
    }
  }

  @Test("catches up from where the store is")
  func catchesUp() async throws {
    let test = TestRealtime(store: .synced([chat: .at(2)]), history: messages(5))
    try await TestRealtime.run(test) { test in
      #expect(await eventually { await test.store.cursors[chat]?.seq == 5 })
      #expect(await test.store.appliedMessages() == [3, 4, 5])
      #expect(await eventually { await test.store.state.lastSyncDate > 1_799_999_000 })
    }
  }

  @Test("applies what is pushed, and asks for what was missed")
  func fillsGap() async throws {
    let test = TestRealtime(.v3, store: .synced([chat: .at(1)]), history: messages(1))
    try await TestRealtime.run(test) { test in
      await write(test.server, 1, push: true)
      #expect(await eventually { await test.store.appliedMessages() == [2] })
      await write(test.server, 2)
      await write(test.server, 1, push: true)
      #expect(await eventually { await test.store.cursors[chat]?.seq == 5 })
      #expect(await test.store.appliedMessages() == [2, 3, 4, 5])
    }
  }

  @Test("a write that fails moves nothing, and is tried again")
  func failedWrite() async throws {
    let store = TestStore.synced([chat: .at(0)])
    await store.fail(with: .rejected(category: "sync_apply:reducer_failed:newMessage:database_busy"))
    let test = TestRealtime(store: store, history: messages(3))
    try await TestRealtime.run(test) { test in
      #expect(await eventually { await test.store.cursors[chat]?.seq == 3 })
      #expect(await test.store.appliedMessages() == [1, 2, 3])
      #expect(await test.store.repairs.isEmpty)
    }
  }

  @Test("too far behind, a chat is rebuilt from a snapshot")
  func rebuildsChat() async throws {
    let test = TestRealtime(store: .synced([chat: .at(1)]), history: messages(9), replayLimit: 3) { call in
      guard case let .getChat(input) = call.input else { return nil }
      return .result(.getChat(.with {
        $0.chat = .with { $0.id = input.peerID.chat.chatID; $0.peerID.chat.chatID = 10; $0.seq = 9 }
        $0.dialog = .with { $0.peer.chat.chatID = 10; $0.chatID = 10 }
      }))
    }
    try await TestRealtime.run(test) { test in
      #expect(await eventually { await test.store.repairs == ["chat"] })
      #expect(await eventually { await test.store.cursors[chat]?.seq == 9 })
    }
  }

  @Test("too far behind, a space is rebuilt from a snapshot")
  func rebuildsSpace() async throws {
    let space = BucketKey.space(id: 5)
    let changes = Array(repeating: Update.OneOf_Update.spaceMemberDelete(.with { $0.spaceID = 5; $0.userID = 9 }), count: 9)
    let test = TestRealtime(store: .synced([space: .at(1)]), history: [space: changes], replayLimit: 3) { call in
      guard case let .getSpace(input) = call.input else { return nil }
      return .result(.getSpace(.with { $0.space.id = input.spaceID }))
    }
    try await TestRealtime.run(test) { test in
      #expect(await eventually { await test.store.repairs == ["space"] })
      #expect(await eventually { await test.store.cursors[space]?.seq == 9 })
    }
  }

  @Test("too far behind, an account is rebuilt from a snapshot, again if the store fails at first")
  func rebuildsAccount() async throws {
    let changes = Array(repeating: Update.OneOf_Update.updateUserSettings(.init()), count: 9)
    let test = TestRealtime(.v3, store: .synced([.user: .at(1)]), history: [.user: changes], replayLimit: 3) { call in
      switch call.method {
      case .getChats: .result(.getChats(.init()))
      case .getMe: .result(.getMe(.with { $0.user.id = 1 }))
      case .getUserSettings: .result(.getUserSettings(.init()))
      default: nil
      }
    }
    await test.store.failRepairs(1)
    try await TestRealtime.run(test) { test in
      #expect(await eventually { await test.server.count(of: .getChats) == 1 })
      #expect(await test.store.cursors[.user]?.seq == 1)
      #expect(await eventually { await test.store.repairs == ["user"] })
      #expect(await eventually { await test.store.cursors[.user]?.seq == 9 })
      #expect(await test.server.count(of: .getChats) == 2)
    }
  }

  @Test("a chat read from its start says which removals it knows of, or is not read yet")
  func fencesRemovals() async throws {
    let test = TestRealtime(.v3, store: .synced([chat: .at(0)]), history: messages(2))
    await test.store.setRemovalRevision(7)
    await test.store.failRevisions(1)
    try await TestRealtime.run(test) { test in
      #expect(await eventually { await test.store.cursors[chat]?.seq == 2 })
      #expect(await test.store.expectedRevisions == [7])
    }
  }

  @Test("an update is only given up on for its content", arguments: [
    ("reducer_failed:newMessage:foreign_key", true), ("sidecars:missing_entity", true),
    ("reducer_failed:messageAttachment:invalid_data", true),
    ("reducer_failed:newMessage:database_busy", false), ("reducer_failed:newMessage:other", false),
    ("sidecars:database_corrupt", false), ("cursor_regression", false),
  ])
  func permanence(category: String, isPermanent: Bool) {
    #expect(UpdateApplyFailure.isPermanent("sync_apply:\(category)") == isPermanent)
  }

  @Test("an account that never synced starts from a snapshot of itself")
  func bootstraps() async throws {
    let settings: [BucketKey: [Update.OneOf_Update]] = [.user: [.updateUserSettings(.init())]]
    let test = TestRealtime(.v3, store: TestStore(), history: settings) { call in
      switch call.method {
      case .getChats: .result(.getChats(.init()))
      case .getMe: .result(.getMe(.with { $0.user.id = 1 }))
      case .getUserSettings: .result(.getUserSettings(.init()))
      default: nil
      }
    }
    try await TestRealtime.run(test) { test in
      #expect(await eventually { await test.store.repairs == ["user"] })
      #expect(await eventually { await test.store.cursors[.user]?.seq == 1 })
      #expect(await eventually { await test.store.state.lastSyncDate > 0 })
      #expect(await test.server.count(of: .getChats) == 1)
    }
  }

  /// The account's snapshot, as the server gives it.
  private static let account: TestServer.Handler = { call in
    switch call.method {
    case .getChats: .result(.getChats(.init()))
    case .getMe: .result(.getMe(.with { $0.user.id = 1 }))
    case .getUserSettings: .result(.getUserSettings(.init()))
    default: nil
    }
  }

  @Test("an account that starts over, with a position ahead of the server's, still starts")
  func startsAheadOfServer() async throws {
    let store = TestStore(cursors: [.user: .at(75), chat: .at(1)])
    await store.setCatchUpTargets([chat: 3])
    let settings = Array(repeating: Update.OneOf_Update.updateUserSettings(.init()), count: 50)
    let history = messages(3).merging([.user: settings]) { $1 }
    try await TestRealtime.run(TestRealtime(.v3, store: store, history: history, handler: Self.account)) { test in
      // The snapshot waits for a chat, which nothing else would fetch yet.
      #expect(await eventually { await store.cursors[chat]?.seq == 3 })
      #expect(await eventually { await store.repairs == ["user, pending", "user"] })
      #expect(await eventually { await store.state.lastSyncDate > 0 })
      // A position never goes back.
      #expect(await store.cursors[.user]?.seq == 75)
      #expect(await test.server.count(of: .getChats) == 1)
    }
  }

  @Test("an account that gave up on a change drops what its snapshot does not have, and looks again")
  func refusedAccountChange() async throws {
    let store = TestStore.synced([.user: .at(1)])
    await store.fail(with: .rejected(category: "sync_apply:reducer_failed:newChat:foreign_key"))
    let before = AccountCatalog(dialogIDs: [10], spaceIDs: [1])
    await store.setCatalog(before)
    let removal = Update.OneOf_Update.userRemovedFromChat(.with { $0.chatID = 10 })
    let history = [BucketKey.user: [Update.OneOf_Update.updateUserSettings(.init())]]
    let server = Mutex<TestServer?>(nil)
    let test = TestRealtime(.v3, store: store, history: history) { call in
      // This happens after the position was taken, and nobody says so.
      if call.method == .getChats, let server = server.withLock({ $0 }) {
        await server.write(.user, .updateUserSettings(.init()), push: false)
        await store.setCatalog(AccountCatalog(dialogIDs: [10, 11], spaceIDs: [1]))
      }
      return await Self.account(call)
    }
    server.withLock { $0 = test.server }
    try await TestRealtime.run(test) { test in
      #expect(await eventually { await store.state.lastSyncDate > 1_799_999_000 })
      await test.server.write(.user, .newChat(.init()), push: false)
      await test.server.write(.user, removal)
      #expect(await eventually { await store.cursors[.user]?.seq == 4 })
      let accounts = await store.accounts
      #expect(accounts.map(\.checkpointState.seq) == [3])
      #expect(accounts.map(\.dropsUnlisted) == [true])
      // A chat that came while the server made its list is not missing there.
      #expect(accounts.map(\.catalogBefore) == [before])
      // Its chats and spaces are in order: they keep their own positions.
      #expect(accounts.map(\.replacesActiveCatalog) == [false])
    }
  }

  @Test("a server whose date went back gets the account and its chats checked")
  func serverRewound() async throws {
    let store = TestStore(lastSyncDate: 1_900_000_000, cursors: [.user: .at(1), chat: .at(1)])
    await store.setCatchUpTargets([chat: 3])
    let settings = Array(repeating: Update.OneOf_Update.updateUserSettings(.init()), count: 2)
    let history = messages(3).merging([.user: settings]) { $1 }
    // The account's own updates do not come before it is checked.
    let isRefused = Mutex(false)
    let test = TestRealtime(.v3, store: store, history: history) { call in
      if case .user = call.getUpdates.bucket.type, isRefused.withLock({ was in defer { was = true }; return !was }) {
        return .error(.with { $0.errorCode = .internalError })
      }
      return await Self.account(call)
    }
    try await TestRealtime.run(test) { _ in
      #expect(await eventually { await store.cursors[chat]?.seq == 3 })
      #expect(await eventually { await store.repairs == ["user, pending", "user"] })
      #expect(await store.accounts.allSatisfy { !$0.dropsUnlisted })
      // It goes on from the server's date, less what may still be on its way.
      #expect(await eventually { await (1_800_000_000 ... 1_800_000_100).contains(store.state.lastSyncDate) })
      // What the account missed itself is fetched, not skipped: a chat may be gone.
      #expect(await eventually { await store.cursors[.user]?.seq == 2 })
      let account = await store.applied.filter { $0.update == settings[0] }
      #expect(account.map(\.seq) == [2])
    }
  }

  @Test("a chat that was removed and came back is fetched from its start when it is read")
  func returnedChat() async throws {
    let test = TestRealtime(.v3, store: .synced([chat: .at(2)]), history: messages(3)) { call in
      call.method == .getChatHistory ? .result(.getChatHistory(.with { $0.seq = 3 })) : nil
    }
    try await TestRealtime.run(test) { test in
      #expect(await eventually { await test.store.cursors[chat]?.seq == 3 })
      await test.store.remove(chat)
      var read = TestTransaction("read")
      read.method = .getChatHistory
      read.type = .query(QueryConfig())
      read.historyReadBucket = chat
      try await test.realtime.send(read)
      #expect(await read.log.events == ["optimistic", "applied"])
      #expect(await test.store.cursors[chat]?.seq == 3)
      #expect(await test.store.appliedMessages() == [3, 1, 2, 3])
    }
  }

  @Test("updates that come with a result are stored when the wait for them ends")
  func applyAndWait() async throws {
    try await TestRealtime.run(TestRealtime(store: .synced([chat: .at(0)]))) { test in
      let update = await test.server.write(chat, .message(1, in: 10), push: false)
      await test.realtime.applyUpdatesAndWait([update])
      #expect(await test.store.appliedMessages() == [1])
      #expect(await test.store.cursors[chat]?.seq == 1)
    }
  }

  @Test("signing out forgets where sync was")
  func signOutForgets() async throws {
    try await TestRealtime.run(TestRealtime(store: .synced([chat: .at(4)]))) { test in
      await test.realtime.loggedOut()
      #expect(await test.store.cursors.isEmpty)
      #expect(await test.realtime.session == nil)
      #expect(await eventually { await !test.server.isConnected })
    }
  }

  @Test("a slow store holds back results, which must not be overtaken, but no file")
  func slowStore() async throws {
    let gate = Gate()
    let test = TestRealtime(.v3, store: .synced([chat: .at(0)]))
    await test.store.hold(at: gate)
    try await TestRealtime.run(test) { test in
      await write(test.server, 1, push: true)
      #expect(await eventually { await gate.arrivals == 1 })
      let call = Task {
        _ = try await test.realtime.callRpcDirect(method: .getMe, input: .getMe(.init()))
        return await test.store.appliedMessages()
      }
      _ = try await test.realtime.callRpcDirect(method: .getFilePart, input: .getFilePart(.init()), timeout: .seconds(1))
      await gate.open()
      let stored = try await call.value
      #expect(stored == [1])
    }
  }
}
