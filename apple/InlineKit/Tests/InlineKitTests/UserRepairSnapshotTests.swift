@testable import Auth
import Foundation
import GRDB
import InlineProtocol
import RealtimeV2
import Testing

@testable import InlineKit

@Suite("User bucket repair")
struct UserRepairSnapshotTests {
  @Test("commits the snapshot checkpoint only after importing the account snapshot")
  func importsSnapshotBeforeAdvancingCursor() async throws {
    let queue = try DatabaseQueue(configuration: AppDatabase.makeConfiguration(passphrase: "123"))
    let appDatabase = try AppDatabase(queue)
    let engine = UpdatesEngine(
      database: appDatabase,
      authenticatedUserID: { 42 },
      validateAccountMutation: { _ in },
      applyUserSettings: { _, _, _ in }
    )

    var user = InlineProtocol.User()
    user.id = 42
    user.firstName = "Recovered"
    var me = InlineProtocol.GetMeResult()
    me.user = user

    let chats = InlineProtocol.GetChatsResult()
    let target = BucketState(date: 200, seq: 50)
    let committed = await engine.applyUserRepair(UserRepairSnapshot(
      chats: chats,
      me: me,
      settings: userSettingsResult(),
      checkpointState: BucketState(date: 220, seq: 55),
      targetState: target,
      mutationToken: accountToken(),
      reason: "test"
    ))

    guard let committed,
          case let .applied(state, seededStates, replayThroughState, retiredBucketKeys) = committed
    else {
      Issue.record("Expected the user repair to win admission")
      return
    }
    #expect(state.seq == 55)
    #expect(state.date == 220)
    #expect(seededStates.isEmpty)
    #expect(replayThroughState == nil)
    #expect(retiredBucketKeys.isEmpty)
    try await queue.read { (db: Database) throws in
      let recoveredUser = try User.fetchOne(db, id: 42)
      #expect(recoveredUser?.firstName == "Recovered")
      let state = try #require(try DbBucketState
        .filter(DbBucketState.Columns.bucketType == BucketKey.user.getBucket())
        .filter(DbBucketState.Columns.entityId == BucketKey.user.getEntityId())
        .fetchOne(db))
      #expect(state.seq == 55)
      #expect(state.date == 220)
    }
  }

  @Test("zero-date bootstrap projections persist independently without committing the user cursor")
  @MainActor
  func bootstrapProjectionsPersistBeforeBaseline() async throws {
    let queue = try DatabaseQueue(configuration: AppDatabase.makeConfiguration(passphrase: "123"))
    let appDatabase = try AppDatabase(queue)
    let settingsRecorder = UserRepairSettingsRecorder()
    let engine = UpdatesEngine(
      database: appDatabase,
      authenticatedUserID: { 42 },
      validateAccountMutation: { _ in },
      applyUserSettings: { _, _, _ in settingsRecorder.applyCount += 1 }
    )
    let checkpoint = BucketState(date: 200, seq: 50)
    var me = InlineProtocol.GetMeResult()
    me.user = .with { $0.id = 42
      $0.firstName = "Visible before baseline"
    }
    var chat = InlineProtocol.Chat()
    chat.id = 8
    chat.date = 20
    chat.title = "Visible chat"
    chat.peerID = chatPeer(8)
    chat.seq = 10
    var chats = InlineProtocol.GetChatsResult()
    chats.chats = [chat]

    #expect(await engine.persistUserBootstrapProjection(.init(
      projection: .me(me),
      checkpointState: checkpoint,
      mutationToken: accountToken()
    )) != nil)
    #expect(await engine.persistUserBootstrapProjection(.init(
      projection: .chats(chats),
      checkpointState: checkpoint,
      mutationToken: accountToken()
    )) != nil)
    #expect(await engine.persistUserBootstrapProjection(.init(
      projection: .settings(userSettingsResult()),
      checkpointState: checkpoint,
      mutationToken: accountToken()
    )) != nil)

    #expect(settingsRecorder.applyCount == 1)
    try await queue.read { (db: Database) throws in
      #expect(try User.fetchOne(db, id: 42)?.firstName == "Visible before baseline")
      #expect(try Chat.fetchOne(db, id: 8)?.title == "Visible chat")
      #expect(try DbBucketState
        .filter(DbBucketState.Columns.bucketType == BucketKey.user.getBucket())
        .fetchCount(db) == 0)
    }
  }

  @Test("final bootstrap admission consumes persisted projections without applying them twice")
  @MainActor
  func bootstrapProjectionsAreAppliedOnlyOnce() async throws {
    let queue = try DatabaseQueue(configuration: AppDatabase.makeConfiguration(passphrase: "123"))
    let appDatabase = try AppDatabase(queue)
    let settingsRecorder = UserRepairSettingsRecorder()
    let engine = UpdatesEngine(
      database: appDatabase,
      authenticatedUserID: { 42 },
      validateAccountMutation: { _ in },
      applyUserSettings: { _, _, _ in settingsRecorder.applyCount += 1 }
    )
    let checkpoint = BucketState(date: 200, seq: 50)
    var firstMe = InlineProtocol.GetMeResult()
    firstMe.user = .with {
      $0.id = 42
      $0.firstName = "First import"
    }
    var firstChat = InlineProtocol.Chat()
    firstChat.id = 8
    firstChat.date = 20
    firstChat.title = "First import"
    firstChat.peerID = chatPeer(8)
    firstChat.seq = 10
    firstChat.lastMsgID = 1
    var firstChats = InlineProtocol.GetChatsResult()
    firstChats.chats = [firstChat]
    firstChats.users = [firstMe.user]
    firstChats.messages = [coldPreview(chatID: 8)]
    let removalRevision = try await queue.read { db in try SyncRemovalRevision.read(db) }

    #expect(await engine.persistUserBootstrapProjection(.init(
      projection: .me(firstMe),
      checkpointState: checkpoint,
      mutationToken: accountToken()
    )) != nil)
    #expect(await engine.persistUserBootstrapProjection(.init(
      projection: .settings(userSettingsResult()),
      checkpointState: checkpoint,
      mutationToken: accountToken()
    )) != nil)

    guard case let .chats(persistence)? = await engine.persistUserBootstrapProjection(.init(
      projection: .chats(firstChats),
      checkpointState: checkpoint,
      mutationToken: accountToken(),
      catalogHistoryAdmission: .init(expectedRemovalRevision: removalRevision, allowedChatIDs: [8])
    )) else {
      Issue.record("Expected the catalog projection to persist")
      return
    }

    var duplicateChat = firstChat
    duplicateChat.title = "Second import"
    var unexpectedChat = InlineProtocol.Chat()
    unexpectedChat.id = 9
    unexpectedChat.date = 20
    unexpectedChat.title = "Must stay absent"
    unexpectedChat.peerID = chatPeer(9)
    unexpectedChat.seq = 10
    var duplicateChats = InlineProtocol.GetChatsResult()
    duplicateChats.chats = [duplicateChat, unexpectedChat]
    var duplicateMe = InlineProtocol.GetMeResult()
    duplicateMe.user = .with {
      $0.id = 42
      $0.firstName = "Second import"
    }

    let outcome = await engine.applyUserRepair(UserRepairSnapshot(
      chats: duplicateChats,
      me: duplicateMe,
      settings: userSettingsResult(),
      checkpointState: checkpoint,
      replayThroughState: checkpoint,
      targetState: .init(date: 0, seq: 0),
      mutationToken: accountToken(),
      bootstrapCatalogPersistence: persistence,
      replacesActiveCatalog: true,
      requiresProjectionAudit: true,
      reason: "fresh_account_bootstrap"
    ))

    guard case let .applied(state, seededStates, _, _)? = outcome else {
      Issue.record("Expected final bootstrap admission to consume the persisted catalog")
      return
    }
    #expect(state.seq == 50)
    #expect(seededStates[.chat(peer: chatPeer(8))]?.seq == 10)
    #expect(settingsRecorder.applyCount == 1)
    try await queue.read { (db: Database) throws in
      #expect(try User.fetchOne(db, id: 42)?.firstName == "First import")
      #expect(try Chat.fetchOne(db, id: 8)?.title == "First import")
      #expect(try Chat.fetchOne(db, id: 9) == nil)
    }
  }

  @Test("catalog replacement requires and preserves its post-projection replay bound")
  func catalogReplacementCarriesReplayBound() async throws {
    let queue = try DatabaseQueue(configuration: AppDatabase.makeConfiguration(passphrase: "123"))
    let appDatabase = try AppDatabase(queue)
    let engine = UpdatesEngine(
      database: appDatabase,
      authenticatedUserID: { 42 },
      validateAccountMutation: { _ in },
      applyUserSettings: { _, _, _ in }
    )
    var me = InlineProtocol.GetMeResult()
    me.user = .with { $0.id = 42 }

    let missingBound = await engine.applyUserRepair(UserRepairSnapshot(
      chats: .init(),
      me: me,
      settings: userSettingsResult(),
      checkpointState: BucketState(date: 220, seq: 55),
      targetState: BucketState(date: 200, seq: 50),
      mutationToken: accountToken(),
      replacesActiveCatalog: true,
      reason: "missing-replay-bound"
    ))
    #expect(missingBound == nil)

    let outcome = await engine.applyUserRepair(UserRepairSnapshot(
      chats: .init(),
      me: me,
      settings: userSettingsResult(),
      checkpointState: BucketState(date: 220, seq: 55),
      replayThroughState: BucketState(date: 230, seq: 57),
      targetState: BucketState(date: 200, seq: 50),
      mutationToken: accountToken(),
      replacesActiveCatalog: true,
      reason: "bounded-account-rebase"
    ))
    guard case let .applied(state, _, replayThroughState, retiredBucketKeys)? = outcome else {
      Issue.record("Expected the bounded account rebase to apply")
      return
    }
    #expect(state.seq == 55)
    #expect(replayThroughState?.date == 230)
    #expect(replayThroughState?.seq == 57)
    #expect(retiredBucketKeys.isEmpty)
  }

  @Test("an account that gave up on a change loses the chat its snapshot does not have")
  func dropsUnlisted() async throws {
    let queue = try DatabaseQueue(configuration: AppDatabase.makeConfiguration(passphrase: "123"))
    let appDatabase = try AppDatabase(queue)
    let engine = UpdatesEngine(
      database: appDatabase,
      authenticatedUserID: { 42 },
      validateAccountMutation: { _ in },
      applyUserSettings: { _, _, _ in }
    )
    func snapshot(
      checkpoint: Int64, listing ids: [Int64], drops: Bool, before: AccountCatalog? = nil
    ) -> UserRepairSnapshot {
      var chats = InlineProtocol.GetChatsResult()
      for id in ids {
        chats.chats.append(.with { $0.id = id; $0.date = 20; $0.title = "\(id)"; $0.peerID = chatPeer(id); $0.seq = 5 })
        chats.dialogs.append(.with { $0.peer = chatPeer(id); $0.chatID = id })
      }
      return UserRepairSnapshot(
        chats: chats,
        me: .with { $0.user = .with { $0.id = 42 } },
        settings: userSettingsResult(),
        checkpointState: BucketState(date: 200 + checkpoint, seq: checkpoint),
        targetState: BucketState(date: 200, seq: 1),
        mutationToken: accountToken(),
        dropsUnlisted: drops,
        catalogBefore: before,
        reason: "test"
      )
    }
    func active() async throws -> [Int64] {
      try await queue.read { try Dialog.catalogActive().fetchAll($0).map(\.id).sorted() }
    }

    _ = await engine.applyUserRepair(snapshot(checkpoint: 5, listing: [8, 9], drops: false))
    #expect(try await active() == [8, 9])
    _ = await engine.applyUserRepair(snapshot(checkpoint: 6, listing: [8], drops: false))
    #expect(try await active() == [8, 9])
    let before = try await GRDBSyncStorage(db: appDatabase).getAccountCatalog()
    #expect(before.dialogIDs == [8, 9])
    // This one comes while the server makes its list.
    _ = await engine.applyUserRepair(snapshot(checkpoint: 6, listing: [8, 10], drops: false))
    let outcome = await engine.applyUserRepair(snapshot(checkpoint: 7, listing: [8], drops: true, before: before))
    // The other chat catches up first.
    guard case let .pending(finalization, _)? = outcome else {
      Issue.record("Expected the repair to wait for a chat")
      return
    }
    #expect(finalization.retiredBucketKeys == [.chat(peer: chatPeer(9))])
    #expect(try await active() == [8, 10])
    // It was there all along, or came back: the next list says so.
    _ = await engine.applyUserRepair(snapshot(checkpoint: 8, listing: [8, 9], drops: false))
    #expect(try await active() == [8, 9, 10])
    // The same when an account starts over.
    #expect(await engine.persistUserBootstrapProjection(.init(
      projection: .chats(snapshot(checkpoint: 9, listing: [8], drops: false).chats),
      checkpointState: BucketState(date: 209, seq: 9),
      mutationToken: accountToken(),
      catalogBefore: before
    )) != nil)
    #expect(try await active() == [8, 10])
  }

  @Test("child catch-up targets keep the user cursor pending until they are durable")
  func childTargetsGateUserCursorFinalization() async throws {
    let queue = try DatabaseQueue(configuration: AppDatabase.makeConfiguration(passphrase: "123"))
    let appDatabase = try AppDatabase(queue)
    let engine = UpdatesEngine(
      database: appDatabase,
      authenticatedUserID: { 42 },
      validateAccountMutation: { _ in },
      applyUserSettings: { _, _, _ in }
    )
    let childKey = BucketKey.chat(peer: chatPeer(7))
    try await queue.write { (db: Database) throws in
      try Chat(
        id: 7,
        date: Date(timeIntervalSince1970: 10),
        type: .thread,
        title: "Cached",
        spaceId: nil
      ).insert(db)
      _ = try GRDBSyncStorage.advanceBucketState(
        for: childKey,
        state: BucketState(date: 10, seq: 1),
        in: db
      )
    }

    var child = InlineProtocol.Chat()
    child.id = 7
    child.date = 20
    child.title = "Catalog Snapshot"
    child.peerID = chatPeer(7)
    child.seq = 5
    var chats = InlineProtocol.GetChatsResult()
    chats.chats = [child]
    var user = InlineProtocol.User()
    user.id = 42
    user.firstName = "Recovered"
    var me = InlineProtocol.GetMeResult()
    me.user = user

    let repair = UserRepairSnapshot(
      chats: chats,
      me: me,
      settings: userSettingsResult(),
      checkpointState: BucketState(date: 220, seq: 55),
      targetState: BucketState(date: 200, seq: 50),
      mutationToken: accountToken(),
      reason: "pending-child-target"
    )
    let outcome = await engine.applyUserRepair(repair)
    guard let outcome,
          case let .pending(finalization, seededStates) = outcome
    else {
      Issue.record("Expected child catch-up to defer the user cursor")
      return
    }
    #expect(seededStates.isEmpty)
    #expect(finalization.expectedUserState.seq == 0)
    #expect(!finalization.expectedUserStateExists)
    #expect(finalization.proposedUserState.seq == 55)
    #expect(finalization.catchUpTargets[childKey] == 5)
    try await queue.read { (db: Database) throws -> Void in
      #expect(try DbBucketState
        .filter(DbBucketState.Columns.bucketType == BucketKey.user.getBucket())
        .fetchCount(db) == 0)
      #expect(try Chat.fetchOne(db, id: 7)?.title == "Cached")
    }

    let repeated = await engine.applyUserRepair(repair)
    guard let repeated,
          case let .pending(repeatedFinalization, _) = repeated
    else {
      Issue.record("Expected a crash-style retry to recover the child demand")
      return
    }
    #expect(repeatedFinalization.catchUpTargets[childKey] == 5)

    let premature = await engine.finalizeUserRepair(
      finalization,
      resolvedTargets: [
        childKey: UserRepairTargetResolution(
          state: BucketState(date: 20, seq: 5),
          authoritative: false
        ),
      ]
    )
    #expect(premature == nil)

    try await queue.write { (db: Database) throws in
      _ = try GRDBSyncStorage.advanceBucketState(
        for: childKey,
        state: BucketState(date: 20, seq: 5),
        in: db
      )
    }
    let finalized = await engine.finalizeUserRepair(
      finalization,
      resolvedTargets: [
        childKey: UserRepairTargetResolution(
          state: BucketState(date: 20, seq: 5),
          authoritative: false
        ),
      ]
    )
    #expect(finalized?.seq == 55)
    try await queue.read { (db: Database) throws in
      let userState = try #require(try DbBucketState
        .filter(DbBucketState.Columns.bucketType == BucketKey.user.getBucket())
        .fetchOne(db))
      #expect(userState.date == 220)
      #expect(userState.seq == 55)
    }
  }

  @Test("a latest child target requires authoritative resolution")
  func latestChildTargetRequiresAuthoritativeResolution() async throws {
    let queue = try DatabaseQueue(configuration: AppDatabase.makeConfiguration(passphrase: "123"))
    let appDatabase = try AppDatabase(queue)
    let engine = UpdatesEngine(
      database: appDatabase,
      authenticatedUserID: { 42 },
      validateAccountMutation: { _ in },
      applyUserSettings: { _, _, _ in }
    )
    let childKey = BucketKey.space(id: 7)
    let childState = BucketState(date: 20, seq: 3)
    try await queue.write { (db: Database) throws in
      try User(
        id: 42,
        email: "restored@example.com",
        firstName: "Restored"
      ).insert(db)
      _ = try GRDBSyncStorage.advanceBucketState(
        for: childKey,
        state: childState,
        in: db
      )
    }
    let finalization = UserRepairFinalization(
      expectedUserState: BucketState(date: 0, seq: 0),
      expectedUserStateExists: false,
      proposedUserState: BucketState(date: 220, seq: 55),
      catchUpTargets: [childKey: 0],
      mutationToken: accountToken()
    )

    let nonAuthoritative = await engine.finalizeUserRepair(
      finalization,
      resolvedTargets: [
        childKey: UserRepairTargetResolution(
          state: childState,
          authoritative: false
        ),
      ]
    )
    #expect(nonAuthoritative == nil)
    let authoritative = await engine.finalizeUserRepair(
      finalization,
      resolvedTargets: [
        childKey: UserRepairTargetResolution(
          state: childState,
          authoritative: true
        ),
      ]
    )
    #expect(authoritative?.seq == 55)
  }

  @Test("an equal-cursor regression audit still discovers child gaps without replaying settings")
  @MainActor
  func equalCursorProjectionAuditDiscoversChildTargets() async throws {
    let queue = try DatabaseQueue(configuration: AppDatabase.makeConfiguration(passphrase: "123"))
    let appDatabase = try AppDatabase(queue)
    let settingsRecorder = UserRepairSettingsRecorder()
    let engine = UpdatesEngine(
      database: appDatabase,
      authenticatedUserID: { 42 },
      validateAccountMutation: { _ in },
      applyUserSettings: { _, _, _ in settingsRecorder.applyCount += 1 }
    )
    let childKey = BucketKey.chat(peer: chatPeer(7))
    try await queue.write { (db: Database) throws in
      try Chat(
        id: 7,
        date: Date(timeIntervalSince1970: 10),
        type: .thread,
        title: "Cached",
        spaceId: nil
      ).insert(db)
      _ = try GRDBSyncStorage.advanceBucketState(
        for: childKey,
        state: BucketState(date: 10, seq: 1),
        in: db
      )
      _ = try GRDBSyncStorage.advanceBucketState(
        for: .user,
        state: BucketState(date: 220, seq: 55),
        in: db
      )
    }

    var child = InlineProtocol.Chat()
    child.id = 7
    child.date = 20
    child.title = "Catalog Snapshot"
    child.peerID = chatPeer(7)
    child.seq = 5
    var chats = InlineProtocol.GetChatsResult()
    chats.chats = [child]
    var user = InlineProtocol.User()
    user.id = 42
    user.firstName = "Audited"
    var me = InlineProtocol.GetMeResult()
    me.user = user

    let outcome = await engine.applyUserRepair(UserRepairSnapshot(
      chats: chats,
      me: me,
      settings: userSettingsResult(),
      checkpointState: BucketState(date: 220, seq: 55),
      targetState: BucketState(date: 220, seq: 55),
      mutationToken: accountToken(),
      requiresProjectionAudit: true,
      reason: "checkpoint_regression"
    ))

    guard let outcome,
          case let .pending(finalization, seededStates) = outcome
    else {
      Issue.record("Expected the regression audit to discover the child gap")
      return
    }
    #expect(settingsRecorder.applyCount == 0)
    #expect(seededStates.isEmpty)
    #expect(finalization.expectedUserStateExists)
    #expect(finalization.expectedUserState.seq == 55)
    #expect(finalization.proposedUserState.seq == 55)
    #expect(finalization.catchUpTargets[childKey] == 5)
    try await queue.read { (db: Database) throws in
      #expect(try Chat.fetchOne(db, id: 7)?.title == "Cached")
      #expect(try User.fetchOne(db, id: 42)?.firstName == "Audited")
      let userState = try #require(try DbBucketState
        .filter(DbBucketState.Columns.bucketType == BucketKey.user.getBucket())
        .fetchOne(db))
      #expect(userState.date == 220)
      #expect(userState.seq == 55)
    }
  }

  @Test("an interrupted fresh catalog replacement restores settings at an equal cursor")
  @MainActor
  func equalCursorCatalogReplacementRestoresSettings() async throws {
    let queue = try DatabaseQueue(configuration: AppDatabase.makeConfiguration(passphrase: "123"))
    let appDatabase = try AppDatabase(queue)
    let settingsRecorder = UserRepairSettingsRecorder()
    let engine = UpdatesEngine(
      database: appDatabase,
      authenticatedUserID: { 42 },
      validateAccountMutation: { _ in },
      applyUserSettings: { _, _, _ in settingsRecorder.applyCount += 1 }
    )
    try await queue.write { (db: Database) throws in
      _ = try GRDBSyncStorage.advanceBucketState(
        for: .user,
        state: BucketState(date: 220, seq: 55),
        in: db
      )
    }
    var me = InlineProtocol.GetMeResult()
    me.user = .with { $0.id = 42; $0.firstName = "Recovered" }

    let outcome = await engine.applyUserRepair(UserRepairSnapshot(
      chats: .init(),
      me: me,
      settings: userSettingsResult(),
      checkpointState: BucketState(date: 220, seq: 55),
      replayThroughState: BucketState(date: 220, seq: 55),
      targetState: BucketState(date: 220, seq: 55),
      mutationToken: accountToken(),
      replacesActiveCatalog: true,
      requiresProjectionAudit: true,
      reason: "fresh_account_bootstrap"
    ))

    guard case let .applied(state, _, replayThroughState, _)? = outcome else {
      Issue.record("Expected the interrupted fresh catalog replacement to reapply")
      return
    }
    #expect(state.seq == 55)
    #expect(replayThroughState?.seq == 55)
    #expect(settingsRecorder.applyCount == 1)
  }

  @Test("a stale repair cannot regress a newer durable cursor")
  @MainActor
  func staleRepairDoesNotRegressCursorOrApplySettings() async throws {
    let queue = try DatabaseQueue(configuration: AppDatabase.makeConfiguration(passphrase: "123"))
    let appDatabase = try AppDatabase(queue)
    let settingsRecorder = UserRepairSettingsRecorder()
    let engine = UpdatesEngine(
      database: appDatabase,
      authenticatedUserID: { 42 },
      validateAccountMutation: { _ in },
      applyUserSettings: { _, _, _ in settingsRecorder.applyCount += 1 }
    )

    try await queue.write { (db: Database) throws in
      _ = try GRDBSyncStorage.advanceBucketState(
        for: .user,
        state: BucketState(date: 300, seq: 75),
        in: db
      )
    }

    var user = InlineProtocol.User()
    user.id = 42
    user.firstName = "Stale"
    var me = InlineProtocol.GetMeResult()
    me.user = user

    let committed = await engine.applyUserRepair(UserRepairSnapshot(
      chats: InlineProtocol.GetChatsResult(),
      me: me,
      settings: userSettingsResult(),
      checkpointState: BucketState(date: 200, seq: 50),
      targetState: BucketState(date: 200, seq: 50),
      mutationToken: accountToken(),
      reason: "stale-test"
    ))

    guard let committed, case let .superseded(currentState, replayThroughState) = committed else {
      Issue.record("Expected the stale repair to lose admission")
      return
    }
    #expect(currentState.seq == 75)
    #expect(currentState.date == 300)
    #expect(replayThroughState == nil)
    #expect(settingsRecorder.applyCount == 0)
    try await queue.read { (db: Database) throws in
      let staleUser = try User.fetchOne(db, id: 42)
      #expect(staleUser == nil)
    }
  }

  @Test("an interrupted bootstrap never resurrects catalog resources from a P0 behind its user cursor")
  @MainActor
  func interruptedBootstrapAcceptsOlderCheckpointWithoutRegression() async throws {
    let queue = try DatabaseQueue(configuration: AppDatabase.makeConfiguration(passphrase: "123"))
    let appDatabase = try AppDatabase(queue)
    let settingsRecorder = UserRepairSettingsRecorder()
    let engine = UpdatesEngine(
      database: appDatabase,
      authenticatedUserID: { 42 },
      validateAccountMutation: { _ in },
      applyUserSettings: { _, _, _ in settingsRecorder.applyCount += 1 }
    )
    try await queue.write { (db: Database) throws in
      try User(id: 42, email: "current@example.com", firstName: "Current").insert(db)
      try DialogFolder(id: 7, title: "Current folder", order: "current").insert(db)
      _ = try GRDBSyncStorage.advanceBucketState(
        for: .user,
        state: BucketState(date: 300, seq: 75),
        in: db
      )
    }
    var me = InlineProtocol.GetMeResult()
    me.user = .with { $0.id = 42
      $0.firstName = "Stale P0"
    }
    var space = InlineProtocol.Space()
    space.id = 9
    space.name = "Recovered space"
    space.date = 20
    space.seq = 11
    var chat = InlineProtocol.Chat()
    chat.id = 8
    chat.date = 20
    chat.title = "Recovered chat"
    chat.spaceID = space.id
    chat.peerID = chatPeer(chat.id)
    chat.seq = 10
    var dialog = InlineProtocol.Dialog()
    dialog.peer = chat.peerID
    dialog.chatID = chat.id
    dialog.open = true
    dialog.order = "dialog-8"
    dialog.folderID = 9
    var chats = InlineProtocol.GetChatsResult()
    chats.users = [
      .with { $0.id = 42
        $0.firstName = "Stale P0"
      },
      .with { $0.id = 99
        $0.firstName = "Missing dependency"
      },
    ]
    chats.spaces = [space]
    chats.chats = [chat]
    chats.folders = [
      .with { $0.id = 7
        $0.title = "Stale folder"
        $0.order = "stale"
      },
      .with { $0.id = 9
        $0.title = "Recovered folder"
        $0.order = "recovered"
      },
    ]
    chats.dialogs = [dialog]
    let checkpoint = BucketState(date: 200, seq: 50)

    guard case let .chats(persistence)? = await engine.persistUserBootstrapProjection(.init(
      projection: .chats(chats),
      checkpointState: checkpoint,
      mutationToken: accountToken()
    )) else {
      Issue.record("Expected the older P0 catalog projection to preserve its safe subset")
      return
    }
    guard case .me? = await engine.persistUserBootstrapProjection(.init(
      projection: .me(me),
      checkpointState: checkpoint,
      mutationToken: accountToken()
    )) else {
      Issue.record("Expected the existing self projection to retain its newer owner")
      return
    }
    guard case .settings? = await engine.persistUserBootstrapProjection(.init(
      projection: .settings(userSettingsResult()),
      checkpointState: checkpoint,
      mutationToken: accountToken()
    )) else {
      Issue.record("Expected settings to retain their newer owner")
      return
    }

    let outcome = await engine.applyUserRepair(UserRepairSnapshot(
      chats: chats,
      me: me,
      settings: userSettingsResult(),
      checkpointState: checkpoint,
      replayThroughState: BucketState(date: 220, seq: 55),
      targetState: BucketState(date: 300, seq: 75),
      mutationToken: accountToken(),
      bootstrapCatalogPersistence: persistence,
      replacesActiveCatalog: true,
      requiresProjectionAudit: true,
      reason: "fresh_account_bootstrap"
    ))

    guard case let .applied(state, _, replayThroughState, retiredBucketKeys)? = outcome else {
      Issue.record("Expected interrupted bootstrap to accept the older checkpoint audit")
      return
    }
    #expect(state.date == 300)
    #expect(state.seq == 75)
    #expect(replayThroughState?.date == 220)
    #expect(replayThroughState?.seq == 55)
    #expect(retiredBucketKeys.isEmpty)
    #expect(persistence.seededStates.isEmpty)
    #expect(settingsRecorder.applyCount == 0)
    try await queue.read { (db: Database) throws in
      #expect(try User.fetchOne(db, id: 42)?.firstName == "Current")
      #expect(try User.fetchOne(db, id: 99)?.firstName == "Missing dependency")
      #expect(try Space.fetchOne(db, id: 9) == nil)
      #expect(try Chat.fetchOne(db, id: 8) == nil)
      #expect(try Dialog.fetchOne(db, id: 8) == nil)
      #expect(try DialogFolder.fetchOne(db, id: 7)?.title == "Current folder")
      #expect(try DialogFolder.fetchOne(db, id: 9) == nil)
      let cursor = try #require(try DbBucketState
        .filter(DbBucketState.Columns.bucketType == BucketKey.user.getBucket())
        .filter(DbBucketState.Columns.entityId == BucketKey.user.getEntityId())
        .fetchOne(db))
      #expect(cursor.date == 300)
      #expect(cursor.seq == 75)
      let spaceCursorCount = try DbBucketState
        .filter(DbBucketState.Columns.bucketType == BucketKey.space(id: 9).getBucket())
        .filter(DbBucketState.Columns.entityId == BucketKey.space(id: 9).getEntityId())
        .fetchCount(db)
      #expect(spaceCursorCount == 0)
      let chatKey = BucketKey.chat(peer: chatPeer(8))
      let chatCursorCount = try DbBucketState
        .filter(DbBucketState.Columns.bucketType == chatKey.getBucket())
        .filter(DbBucketState.Columns.entityId == chatKey.getEntityId())
        .fetchCount(db)
      #expect(chatCursorCount == 0)
    }
  }

  @Test("a newer user cursor fills a missing self row without overwriting present state")
  func interruptedBootstrapFillsOnlyMissingSelfProjection() async throws {
    let queue = try DatabaseQueue(configuration: AppDatabase.makeConfiguration(passphrase: "123"))
    let appDatabase = try AppDatabase(queue)
    let engine = UpdatesEngine(
      database: appDatabase,
      authenticatedUserID: { 42 },
      validateAccountMutation: { _ in },
      applyUserSettings: { _, _, _ in }
    )
    try await queue.write { (db: Database) throws in
      _ = try GRDBSyncStorage.advanceBucketState(
        for: .user,
        state: BucketState(date: 300, seq: 75),
        in: db
      )
    }
    var me = InlineProtocol.GetMeResult()
    me.user = .with {
      $0.id = 42
      $0.firstName = "Recovered self"
    }

    guard case .me? = await engine.persistUserBootstrapProjection(.init(
      projection: .me(me),
      checkpointState: BucketState(date: 200, seq: 50),
      mutationToken: accountToken()
    )) else {
      Issue.record("Expected the newer cursor to retain ownership")
      return
    }

    try await queue.read { (db: Database) throws in
      #expect(try User.fetchOne(db, id: 42)?.firstName == "Recovered self")
      let cursor = try #require(try DbBucketState
        .filter(DbBucketState.Columns.bucketType == BucketKey.user.getBucket())
        .filter(DbBucketState.Columns.entityId == BucketKey.user.getEntityId())
        .fetchOne(db))
      #expect(cursor.date == 300)
      #expect(cursor.seq == 75)
    }
  }

  @Test("a delayed regression audit preserves user projections newer than its checkpoint")
  func delayedProjectionAuditDoesNotClobberNewerUserState() async throws {
    let queue = try DatabaseQueue(configuration: AppDatabase.makeConfiguration(passphrase: "123"))
    let appDatabase = try AppDatabase(queue)
    let engine = UpdatesEngine(
      database: appDatabase,
      authenticatedUserID: { 42 },
      validateAccountMutation: { _ in },
      applyUserSettings: { _, _, _ in }
    )
    try await queue.write { (db: Database) throws in
      try User(id: 42, email: "current@example.com", firstName: "Current").insert(db)
      try DialogFolder(id: 7, title: "Current folder", order: "a").insert(db)
      _ = try GRDBSyncStorage.advanceBucketState(for: .user, state: BucketState(date: 230, seq: 56), in: db)
    }
    var me = InlineProtocol.GetMeResult()
    me.user = .with { $0.id = 42; $0.firstName = "Stale" }
    var chats = InlineProtocol.GetChatsResult()
    chats.users = [me.user]
    chats.folders = [.with { $0.id = 7; $0.title = "Stale folder"; $0.order = "b" }]
    let outcome = await engine.applyUserRepair(UserRepairSnapshot(
      chats: chats,
      me: me,
      settings: userSettingsResult(),
      checkpointState: BucketState(date: 220, seq: 55),
      targetState: BucketState(date: 220, seq: 55),
      mutationToken: accountToken(),
      requiresProjectionAudit: true,
      reason: "delayed-regression-audit"
    ))
    guard case let .applied(state, _, replayThroughState, retiredBucketKeys)? = outcome else {
      Issue.record("Expected a child-only audit to finish without rewriting the user projection")
      return
    }
    #expect(state.seq == 56)
    #expect(replayThroughState == nil)
    #expect(retiredBucketKeys.isEmpty)
    try await queue.read { (db: Database) throws -> Void in
      #expect(try User.fetchOne(db, id: 42)?.firstName == "Current")
      #expect(try DialogFolder.fetchOne(db, id: 7)?.title == "Current folder")
    }
  }

  @Test("record-local snapshot failures preserve healthy siblings and their cursors")
  func incompleteSnapshotPreservesHealthySiblings() async throws {
    let queue = try DatabaseQueue(configuration: AppDatabase.makeConfiguration(passphrase: "123"))
    let appDatabase = try AppDatabase(queue)
    let engine = UpdatesEngine(
      database: appDatabase,
      authenticatedUserID: { 42 },
      validateAccountMutation: { _ in },
      applyUserSettings: { _, _, _ in }
    )

    var invalidChat = InlineProtocol.Chat()
    invalidChat.id = 7
    invalidChat.seq = 9
    var validChat = InlineProtocol.Chat()
    validChat.id = 8
    validChat.date = 20
    validChat.title = "Healthy"
    validChat.peerID = chatPeer(8)
    validChat.seq = 10
    validChat.lastMsgID = 1
    var chats = InlineProtocol.GetChatsResult()
    chats.chats = [invalidChat, validChat]

    var user = InlineProtocol.User()
    user.id = 42
    user.firstName = "Recovered"
    var me = InlineProtocol.GetMeResult()
    me.user = user

    chats.users = [user]
    chats.messages = [coldPreview(chatID: 8)]
    let removalRevision = try await queue.read { db in try SyncRemovalRevision.read(db) }
    let committed = await engine.applyUserRepair(UserRepairSnapshot(
      chats: chats,
      me: me,
      settings: userSettingsResult(),
      checkpointState: BucketState(date: 200, seq: 50),
      replayThroughState: BucketState(date: 200, seq: 50),
      targetState: BucketState(date: 200, seq: 50),
      mutationToken: accountToken(),
      catalogHistoryAdmission: .init(expectedRemovalRevision: removalRevision, allowedChatIDs: [8]),
      replacesActiveCatalog: true,
      reason: "invalid-snapshot-test"
    ))

    guard case let .applied(state, seededStates, replayThroughState, retiredBucketKeys)? = committed else {
      Issue.record("Expected the healthy account projection to commit")
      return
    }
    #expect(state.date == 200)
    #expect(state.seq == 50)
    #expect(seededStates[.chat(peer: chatPeer(8))]?.seq == 10)
    #expect(replayThroughState?.seq == 50)
    #expect(retiredBucketKeys.isEmpty)
    try await queue.read { (db: Database) throws in
      let importedUser = try User.fetchOne(db, id: 42)
      #expect(importedUser?.firstName == "Recovered")
      #expect(try Chat.fetchOne(db, id: 7) == nil)
      #expect(try Chat.fetchOne(db, id: 8)?.title == "Healthy")
      let userCursor = try #require(try DbBucketState
        .filter(DbBucketState.Columns.bucketType == BucketKey.user.getBucket())
        .filter(DbBucketState.Columns.entityId == BucketKey.user.getEntityId())
        .fetchOne(db))
      #expect(userCursor.seq == 50)
      let invalidKey = BucketKey.chat(peer: chatPeer(7))
      #expect(try DbBucketState
        .filter(DbBucketState.Columns.bucketType == invalidKey.getBucket())
        .filter(DbBucketState.Columns.entityId == invalidKey.getEntityId())
        .fetchCount(db) == 0)
    }
  }

  @Test("snapshot user must match the authenticated account")
  func mismatchedUserDoesNotAdvance() async throws {
    let queue = try DatabaseQueue(configuration: AppDatabase.makeConfiguration(passphrase: "123"))
    let appDatabase = try AppDatabase(queue)
    let engine = UpdatesEngine(
      database: appDatabase,
      authenticatedUserID: { 42 },
      validateAccountMutation: { _ in },
      applyUserSettings: { _, _, _ in }
    )

    var user = InlineProtocol.User()
    user.id = 99
    var me = InlineProtocol.GetMeResult()
    me.user = user

    let committed = await engine.applyUserRepair(UserRepairSnapshot(
      chats: InlineProtocol.GetChatsResult(),
      me: me,
      settings: userSettingsResult(),
      checkpointState: BucketState(date: 200, seq: 50),
      targetState: BucketState(date: 200, seq: 50),
      mutationToken: accountToken(),
      reason: "wrong-user-test"
    ))

    #expect(committed == nil)
    try await queue.read { (db: Database) throws in
      let bucketCount = try DbBucketState.fetchCount(db)
      #expect(bucketCount == 0)
    }
  }

  @Test("checkpoint below the replacement target cannot advance")
  func staleCheckpointDoesNotAdvance() async throws {
    let queue = try DatabaseQueue(configuration: AppDatabase.makeConfiguration(passphrase: "123"))
    let appDatabase = try AppDatabase(queue)
    let engine = UpdatesEngine(
      database: appDatabase,
      authenticatedUserID: { 42 },
      validateAccountMutation: { _ in },
      applyUserSettings: { _, _, _ in }
    )

    var user = InlineProtocol.User()
    user.id = 42
    var me = InlineProtocol.GetMeResult()
    me.user = user

    let committed = await engine.applyUserRepair(UserRepairSnapshot(
      chats: InlineProtocol.GetChatsResult(),
      me: me,
      settings: userSettingsResult(),
      checkpointState: BucketState(date: 210, seq: 49),
      targetState: BucketState(date: 200, seq: 50),
      mutationToken: accountToken(),
      reason: "checkpoint-behind-test"
    ))

    #expect(committed == nil)
    try await queue.read { (db: Database) throws in
      let bucketCount = try DbBucketState.fetchCount(db)
      let importedUser = try User.fetchOne(db, id: 42)
      #expect(bucketCount == 0)
      #expect(importedUser == nil)
    }
  }

  @Test("a suspended settings apply fences account generation and reentrant user batches")
  func suspendedSettingsApplyRejectsCursorAndGenerationRace() async throws {
    let queue = try DatabaseQueue(configuration: AppDatabase.makeConfiguration(passphrase: "123"))
    let appDatabase = try AppDatabase(queue)
    let gate = UserRepairSettingsGate()
    let validator = UserRepairTokenValidator()
    let recorder = UserRepairApplyRecorder()
    let engine = UpdatesEngine(
      database: appDatabase,
      authenticatedUserID: { 42 },
      validateAccountMutation: { token in
        try validator.validate(token)
      },
      applyUserSettings: { _, _, token in
        await gate.suspendUntilReleased()
        try validator.validate(token)
        await recorder.record()
      }
    )

    var user = InlineProtocol.User()
    user.id = 42
    user.firstName = "Must Not Import"
    var me = InlineProtocol.GetMeResult()
    me.user = user
    let repair = UserRepairSnapshot(
      chats: InlineProtocol.GetChatsResult(),
      me: me,
      settings: userSettingsResult(),
      checkpointState: BucketState(date: 220, seq: 55),
      targetState: BucketState(date: 200, seq: 50),
      mutationToken: accountToken(),
      reason: "suspended-settings-race"
    )
    let repairTask = Task {
      await engine.applyUserRepair(repair)
    }

    await gate.waitUntilSuspended()
    var settings = InlineProtocol.UpdateUserSettings()
    settings.settings = .with {
      $0.notificationSettings = .with { $0.silent = true }
    }
    var settingsUpdate = InlineProtocol.Update()
    settingsUpdate.seq = 1
    settingsUpdate.date = 10
    settingsUpdate.update = .updateUserSettings(settings)
    let reentrant = await engine.applyBatch(
      updates: [settingsUpdate],
      source: .syncCatchup,
      bucketCommit: UpdateBucketCommit(
        key: .user,
        state: BucketState(date: 10, seq: 1),
        expectedStartState: BucketState(date: 0, seq: 0)
      ),
      mutationToken: accountToken()
    )
    #expect(!reentrant.succeeded)

    try await queue.write { (db: Database) throws in
      _ = try GRDBSyncStorage.advanceBucketState(
        for: .user,
        state: BucketState(date: 230, seq: 60),
        in: db
      )
    }
    validator.invalidate()
    await gate.release()

    let outcome = await repairTask.value
    let applyCount = await recorder.count()
    #expect(outcome == nil)
    #expect(applyCount == 0)
    try await queue.read { (db: Database) throws in
      #expect(try User.fetchOne(db, id: 42) == nil)
      let state = try #require(try DbBucketState.fetchOne(db))
      #expect(state.date == 230)
      #expect(state.seq == 60)
    }
  }

  private func coldPreview(chatID: Int64) -> InlineProtocol.Message {
    .with {
      $0.id = 1
      $0.chatID = chatID
      $0.peerID = chatPeer(chatID)
      $0.fromID = 42
      $0.date = 20
      $0.message = "Cold preview"
    }
  }

  private func userSettingsResult() -> InlineProtocol.GetUserSettingsResult {
    var result = InlineProtocol.GetUserSettingsResult()
    result.userSettings = .init()
    return result
  }

  private func chatPeer(_ chatID: Int64) -> InlineProtocol.Peer {
    .with { $0.chat.chatID = chatID }
  }

  private func accountToken() -> AuthAccountMutationToken {
    AuthAccountMutationToken(generation: 1, userID: 42)
  }
}

@MainActor
private final class UserRepairSettingsRecorder {
  var applyCount = 0
}

private enum UserRepairRaceError: Error {
  case staleToken
}

private final class UserRepairTokenValidator: @unchecked Sendable {
  private let lock = NSLock()
  private var isValid = true

  func validate(_: AuthAccountMutationToken) throws {
    lock.lock()
    defer { lock.unlock() }
    guard isValid else { throw UserRepairRaceError.staleToken }
  }

  func invalidate() {
    lock.lock()
    isValid = false
    lock.unlock()
  }
}

private actor UserRepairSettingsGate {
  private var isSuspended = false
  private var suspensionWaiters: [CheckedContinuation<Void, Never>] = []
  private var releaseContinuation: CheckedContinuation<Void, Never>?

  func suspendUntilReleased() async {
    isSuspended = true
    let waiters = suspensionWaiters
    suspensionWaiters.removeAll()
    for waiter in waiters {
      waiter.resume()
    }
    await withCheckedContinuation { continuation in
      releaseContinuation = continuation
    }
  }

  func waitUntilSuspended() async {
    guard !isSuspended else { return }
    await withCheckedContinuation { continuation in
      suspensionWaiters.append(continuation)
    }
  }

  func release() {
    releaseContinuation?.resume()
    releaseContinuation = nil
  }
}

private actor UserRepairApplyRecorder {
  private var applyCount = 0

  func record() {
    applyCount += 1
  }

  func count() -> Int {
    applyCount
  }
}
