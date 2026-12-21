import Foundation
@testable import InlineKit
import InlineProtocol
import Testing

@Suite("User settings refresh", .serialized)
@MainActor
struct INUserSettingsRefreshTests {
  @Test("iPad hardware Return defaults on and preserves local choices", arguments: [nil, false, true] as [Bool?])
  func hardwareReturnIsLocal(savedChoice: Bool?) async throws {
    let harness = try makeHarness()
    defer { harness.removeUserDefaults() }
    #expect(harness.settings.compose.sendWithReturnOnIPad)
    if let savedChoice {
      harness.settings.compose.sendWithReturnOnIPad = savedChoice
    }
    let expected = savedChoice ?? true
    #expect(ComposeSettingsManager(localDefaults: harness.userDefaults).sendWithReturnOnIPad == expected)
    harness.settings.updateFromServer(.with {
      $0.composeSettings.replacePastedLinksWithTitles = true
    })
    #expect(harness.settings.compose.sendWithReturnOnIPad == expected)
    // Let the actual shared-settings debounce complete; a local toggle must never reach it.
    try await Task.sleep(for: .milliseconds(400))
    #expect(await harness.saver.callCount == 0)
    let relaunched = INUserSettings(
      userDefaults: harness.userDefaults,
      currentUserID: { 1 },
      fetchUserSettings: { InlineProtocol.UserSettings() },
      saveUserSettings: { _ in Issue.record("Local Return preference unexpectedly synced") }
    )
    #expect(relaunched.compose.sendWithReturnOnIPad == expected)
    let encoded = try JSONEncoder().encode(relaunched.compose)
    let values = try #require(JSONSerialization.jsonObject(with: encoded) as? [String: Any])
    #expect(values["sendWithReturnOnIPad"] == nil)
    #expect(relaunched.compose.toProtocol().replacePastedLinksWithTitles)
  }

  @Test("gesture edits sync while local overrides never publish")
  func gestureSyncAndLocalOverride() async throws {
    let harness = try makeHarness(controlledSaves: true)
    defer { harness.removeUserDefaults() }
    let gestures = harness.settings.messageGestures
    #expect(gestures.syncEnabled)
    gestures.doubleTapAction = .reply
    gestures.holdAction = .toggleHeart
    gestures.swipeToReplyDirection = .leftToRight
    await harness.saver.waitForCalls(1)
    let saved = try #require(await harness.saver.savedValues.last)
    #expect(saved.hasMessageGestureSettings)
    let savedGestures = MessageGestureValues(saved.messageGestureSettings)
    #expect(savedGestures.doubleTapAction == .reply)
    #expect(savedGestures.holdAction == .toggleHeart)
    #expect(savedGestures.swipeToReplyDirection == .leftToRight)
    await harness.saver.succeed()
    await settle()

    gestures.syncEnabled = false
    gestures.doubleTapAction = .none
    harness.settings.compose.replacePastedLinksWithTitles = true
    await harness.saver.waitForCalls(2)
    let localSave = try #require(await harness.saver.savedValues.last)
    #expect(!localSave.hasMessageGestureSettings)
    await harness.saver.succeed()
    await settle()

    var remote = MessageGestureValues()
    remote.doubleTapAction = .toggleThumbsUp
    harness.settings.updateFromServer(.with { $0.messageGestureSettings = remote.toProtocol() })
    #expect(gestures.doubleTapAction == .none)
    gestures.syncEnabled = true
    #expect(gestures.doubleTapAction == .toggleThumbsUp)
    #expect(await harness.saver.callCount == 2)
  }

  @Test("remote gestures are retained while an unrelated setting saves", arguments: [true, false])
  func remoteGesturesDuringUnrelatedSave(syncEnabled: Bool) async throws {
    let harness = try makeHarness(controlledSaves: true)
    defer { harness.removeUserDefaults() }
    let gestures = harness.settings.messageGestures
    gestures.syncEnabled = syncEnabled
    if !syncEnabled { gestures.doubleTapAction = .none }
    harness.settings.compose.replacePastedLinksWithTitles = true
    await harness.saver.waitForCalls(1)
    var remote = MessageGestureValues()
    remote.doubleTapAction = .reply
    harness.settings.updateFromServer(.with { $0.messageGestureSettings = remote.toProtocol() })
    #expect(harness.settings.compose.replacePastedLinksWithTitles)
    #expect(gestures.doubleTapAction == (syncEnabled ? .reply : .none))
    gestures.syncEnabled = true
    #expect(gestures.doubleTapAction == .reply)
    #expect(await harness.saver.savedValues.last?.hasMessageGestureSettings == false)
    await harness.saver.succeed()
    await settle()

    let relaunched = INUserSettings(
      userDefaults: harness.userDefaults,
      currentUserID: { 1 },
      fetchUserSettings: { InlineProtocol.UserSettings() },
      saveUserSettings: { _ in }
    )
    #expect(relaunched.messageGestures.doubleTapAction == .reply)
  }

  @Test("opting out keeps a queued shared edit separate from later local edits")
  func optingOutDuringDebounce() async throws {
    let harness = try makeHarness(controlledSaves: true)
    defer { harness.removeUserDefaults() }
    let gestures = harness.settings.messageGestures
    gestures.doubleTapAction = .reply
    gestures.syncEnabled = false
    gestures.doubleTapAction = .toggleHeart
    await harness.saver.waitForCalls(1)
    let saved = try #require(await harness.saver.savedValues.last)
    #expect(MessageGestureValues(saved.messageGestureSettings).doubleTapAction == .reply)
    #expect(gestures.doubleTapAction == .toggleHeart)
    await harness.saver.succeed()
    gestures.syncEnabled = true
    #expect(gestures.doubleTapAction == .reply)
  }

  @Test("failed gesture edits survive relaunch and retry before refresh")
  func pendingGestureSurvivesRelaunch() async throws {
    let harness = try makeHarness(controlledSaves: true)
    defer { harness.removeUserDefaults() }
    harness.settings.messageGestures.doubleTapAction = .reply
    await harness.saver.waitForCalls(1)
    await harness.saver.fail()
    await settle()

    let fetcher = ControlledUserSettingsFetcher()
    let saver = ControlledUserSettingsSaver(isControlled: true)
    let relaunched = makeSettings(harness.userDefaults, account: harness.account, fetcher: fetcher, saver: saver)
    #expect(relaunched.messageGestures.doubleTapAction == .reply)
    let refresh = Task { await relaunched.refresh(reason: .authenticatedScene) }
    await saver.waitForCalls(1)
    let saved = try #require(await saver.savedValues.last)
    #expect(MessageGestureValues(saved.messageGestureSettings).doubleTapAction == .reply)
    #expect(await fetcher.callCount == 0)
    await saver.succeed()
    await fetcher.waitForCalls(1)
    await fetcher.succeed(saved)
    await refresh.value
    #expect(relaunched.messageGestures.doubleTapAction == .reply)
    #expect(await saver.callCount == 1)
  }

  @Test("link shortening stays opt-in for new and older settings, preserving saved choices")
  func linkShorteningRemainsOptIn() throws {
    #expect(!ComposeSettingsManager().replacePastedLinksWithTitles)
    #expect(!ComposeSettingsManager(from: InlineProtocol.ComposeSettings()).replacePastedLinksWithTitles)
    let missing = try JSONDecoder().decode(ComposeSettingsManager.self, from: Data("{}".utf8))
    #expect(!missing.replacePastedLinksWithTitles)
    for enabled in [false, true] {
      let settings = ComposeSettingsManager(replacePastedLinksWithTitles: enabled)
      let saved = try JSONEncoder().encode(settings)
      #expect(try JSONDecoder().decode(ComposeSettingsManager.self, from: saved).replacePastedLinksWithTitles == enabled)
      #expect(ComposeSettingsManager(from: settings.toProtocol()).replacePastedLinksWithTitles == enabled)
    }
  }

  @Test("global settings mutations share a durable account-local execution lane")
  func globalSettingsMutationsAreDurableAndOrdered() throws {
    let first = UpdateUserSettingsTransaction(userSettings: .with { $0.notificationSettings.mode = .all })
    let second = UpdateUserSettingsTransaction(userSettings: .with { $0.notificationSettings.mode = .none })

    #expect(first.executionKey == second.executionKey)
    guard case .mutation = first.type else {
      Issue.record("Expected a mutation transaction")
      return
    }
    #expect(first.reconnectReplayPolicy == nil)

    let restored = try JSONDecoder().decode(
      UpdateUserSettingsTransaction.Context.self,
      from: JSONEncoder().encode(second.context)
    )
    #expect(restored.userSettings == second.context.userSettings)
  }

  @Test("transactions queued by earlier versions keep privacy absent and reactions unchanged")
  func legacyNotificationTransactionKeepsPrivacyAbsent() throws {
    let legacyContext = try JSONDecoder().decode(
      UpdateUserSettingsTransaction.Context.self,
      from: Data(#"{"notificationSettings":{"mode":"none","silent":true,"disableDmNotifications":false}}"#.utf8)
    )
    let transaction = UpdateUserSettingsTransaction(userSettings: legacyContext.userSettings)

    guard case let .updateUserSettings(input) = transaction.input(from: transaction.context) else {
      Issue.record("Expected an updateUserSettings input")
      return
    }
    #expect(input.userSettings.hasNotificationSettings)
    #expect(input.userSettings.notificationSettings.mode == .none)
    #expect(input.userSettings.notificationSettings.silent)
    #expect(!input.userSettings.notificationSettings.hasReactions)
    #expect(!input.userSettings.hasPrivacySettings)
    #expect(!input.userSettings.hasComposeSettings)
  }

  @Test("saves compose edits through the shared user-settings lane")
  func savesComposeEdits() async throws {
    let harness = try makeHarness(controlledSaves: true)
    defer { harness.removeUserDefaults() }

    harness.settings.compose.replacePastedLinksWithTitles = true

    await harness.saver.waitForCalls(1)
    let saved = try #require(await harness.saver.savedValues.last)
    #expect(saved.composeSettings.replacePastedLinksWithTitles)
    await harness.saver.succeed()
  }

  @Test("saves only the edited fields")
  func savesOnlyEditedFields() async throws {
    let harness = try makeHarness(controlledSaves: true)
    defer { harness.removeUserDefaults() }

    harness.settings.compose.replacePastedLinksWithTitles = true
    await harness.saver.waitForCalls(1)
    let compose = try #require(await harness.saver.savedValues.last)
    #expect(compose.hasComposeSettings)
    #expect(!compose.hasNotificationSettings)
    #expect(!compose.hasPrivacySettings)
    #expect(!compose.hasMessageGestureSettings)
    await harness.saver.succeed()
    await settle()

    harness.settings.privacy.appearInGlobalSearch = false
    await harness.saver.waitForCalls(2)
    let privacy = try #require(await harness.saver.savedValues.last)
    #expect(privacy.hasPrivacySettings)
    #expect(privacy.privacySettings.hasAppearInGlobalSearch)
    #expect(!privacy.privacySettings.hasShareTimeZone)
    #expect(!privacy.hasComposeSettings)
    #expect(!privacy.hasNotificationSettings)
    await harness.saver.succeed()
  }

  @Test("reaction notifications are off by default and sync only when changed")
  func reactionNotificationSetting() async throws {
    let harness = try makeHarness(controlledSaves: true)
    defer { harness.removeUserDefaults() }
    #expect(!harness.settings.notification.reactions)

    harness.settings.notification.silent = true
    await harness.saver.waitForCalls(1)
    let soundOnly = try #require(await harness.saver.savedValues.last)
    #expect(soundOnly.notificationSettings.silent)
    #expect(!soundOnly.notificationSettings.hasReactions)
    await harness.saver.succeed()
    await settle()

    harness.settings.notification.reactions = true
    await harness.saver.waitForCalls(2)
    let reactions = try #require(await harness.saver.savedValues.last)
    #expect(reactions.notificationSettings.hasReactions)
    #expect(reactions.notificationSettings.reactions)
    // Older servers reset mode and sound when a notification section omits them.
    #expect(reactions.notificationSettings.mode == .all)
    #expect(reactions.notificationSettings.silent)
    await harness.saver.succeed()
    await settle()

    harness.settings.updateFromServer(.with { $0.notificationSettings = .with { $0.mode = .all } })
    #expect(!harness.settings.notification.reactions)
  }

  @Test("a remote change applies while a local save is pending")
  func remoteChangeAppliesDuringPendingSave() async throws {
    let harness = try makeHarness(controlledSaves: true)
    defer { harness.removeUserDefaults() }

    harness.settings.compose.replacePastedLinksWithTitles = true
    await harness.saver.waitForCalls(1)
    harness.settings.updateFromServer(.with {
      $0.privacySettings = .with { $0.appearInGlobalSearch = false }
      $0.composeSettings = .with { $0.replacePastedLinksWithTitles = false }
    })
    #expect(!harness.settings.privacy.appearInGlobalSearch)
    #expect(harness.settings.compose.replacePastedLinksWithTitles)

    await harness.saver.succeed()
    await settle()
    #expect(!harness.settings.privacy.appearInGlobalSearch)
    #expect(harness.settings.compose.replacePastedLinksWithTitles)
    #expect(await harness.saver.callCount == 1)
  }

  @Test("an edit made during a save is sent after it")
  func editDuringSaveIsSentNext() async throws {
    let harness = try makeHarness(controlledSaves: true)
    defer { harness.removeUserDefaults() }

    harness.settings.notification.mode = .none
    await harness.saver.waitForCalls(1)
    harness.settings.notification.mode = .mentions
    await settle()
    await harness.saver.succeed()

    await harness.saver.waitForCalls(2)
    let second = try #require(await harness.saver.savedValues.last)
    #expect(second.notificationSettings.mode == .mentions)
    await harness.saver.succeed()
    await settle()
    #expect(harness.settings.notification.mode == .mentions)
  }

  @Test("a failed save retries without waiting for a refresh")
  func failedSaveRetriesOnItsOwn() async throws {
    let harness = try makeHarness(controlledSaves: true, retryDelays: [.milliseconds(20)])
    defer { harness.removeUserDefaults() }

    harness.settings.notification.mode = .none
    await harness.saver.waitForCalls(1)
    await harness.saver.fail()

    await harness.saver.waitForCalls(2)
    let retry = try #require(await harness.saver.savedValues.last)
    #expect(retry.notificationSettings.mode == .none)
    await harness.saver.succeed()
    await settle()
    #expect(await harness.fetcher.callCount == 0)
  }

  @Test("coalesces concurrent refreshes for the same account")
  func coalescesConcurrentRefreshes() async throws {
    let harness = try makeHarness()
    defer { harness.removeUserDefaults() }

    let first = Task {
      await harness.settings.refresh(reason: .authenticatedScene)
    }
    let second = Task {
      await harness.settings.refresh(reason: .notificationPresentation)
    }

    await harness.fetcher.waitForCalls(1)
    let callCount = await harness.fetcher.callCount
    #expect(callCount == 1)

    await harness.fetcher.succeed(serverSettings(mode: .onlyMentions, silent: true))
    await first.value
    await second.value

    #expect(harness.settings.notification.mode == .onlyMentions)
    #expect(harness.settings.notification.silent)
    #expect(harness.settings.notification.disableDmNotifications)
  }

  @Test("notification presentation replaces a stale cached value with the server value")
  func notificationPresentationRefreshesCachedValue() async throws {
    let harness = try makeHarness(cachedMode: .mentions)
    defer { harness.removeUserDefaults() }

    #expect(harness.settings.notification.mode == .mentions)

    let refresh = Task {
      await harness.settings.refresh(reason: .notificationPresentation)
    }
    await harness.fetcher.waitForCalls(1)
    await harness.fetcher.succeed(serverSettings(mode: .onlyMentions))
    await refresh.value

    #expect(harness.settings.notification.mode == .onlyMentions)
    #expect(harness.settings.notification.disableDmNotifications)
  }

  @Test("keeps a local edit made while refresh is in flight")
  func rejectsResponseAfterLocalEdit() async throws {
    let harness = try makeHarness()
    defer { harness.removeUserDefaults() }

    let refresh = Task {
      await harness.settings.refresh(reason: .notificationPresentation)
    }
    await harness.fetcher.waitForCalls(1)

    harness.settings.notification.mode = .onlyMentions
    await harness.fetcher.succeed(serverSettings(mode: .none))
    await refresh.value

    #expect(harness.settings.notification.mode == .onlyMentions)

    // Let the injected no-op debounce complete before releasing the harness.
    try await Task.sleep(for: .milliseconds(350))
    #expect(harness.settings.notification.mode == .onlyMentions)
  }

  @Test("saves privacy edits through the shared user-settings lane")
  func savesPrivacyEdits() async throws {
    let harness = try makeHarness(controlledSaves: true)
    defer { harness.removeUserDefaults() }

    harness.settings.privacy.shareTimeZone = false
    harness.settings.privacy.appearInGlobalSearch = false

    await harness.saver.waitForCalls(1)
    let saved = try #require(await harness.saver.savedValues.last)
    #expect(saved.privacySettings.hasShareTimeZone && !saved.privacySettings.shareTimeZone)
    #expect(saved.privacySettings.hasAppearInGlobalSearch && !saved.privacySettings.appearInGlobalSearch)
    await harness.saver.succeed()
  }

  @Test("rejects a response fetched for a previous account")
  func rejectsResponseAfterAccountSwitch() async throws {
    let harness = try makeHarness()
    defer { harness.removeUserDefaults() }

    let refresh = Task {
      await harness.settings.refresh(reason: .authenticatedScene)
    }
    await harness.fetcher.waitForCalls(1)

    harness.account.userID = 2
    await harness.fetcher.succeed(serverSettings(mode: .none))
    await refresh.value

    #expect(harness.settings.notification.mode == .all)
  }

  @Test("preserves cached settings when refresh fails")
  func preservesCacheAfterFailure() async throws {
    let harness = try makeHarness(cachedMode: .mentions)
    defer { harness.removeUserDefaults() }

    let refresh = Task {
      await harness.settings.refresh(reason: .notificationPresentation)
    }
    await harness.fetcher.waitForCalls(1)
    await harness.fetcher.fail()
    await refresh.value

    #expect(harness.settings.notification.mode == .mentions)
  }

  @Test("rejects a deferred live update received for a previous account")
  func rejectsDeferredLiveUpdateAfterAccountSwitch() throws {
    let harness = try makeHarness()
    defer { harness.removeUserDefaults() }

    harness.account.userID = 2
    harness.settings.updateFromServer(
      .with { $0.notificationSettings = .with { $0.mode = .none } },
      receivingUserID: 1
    )

    #expect(harness.settings.notification.mode == .all)
  }

  @Test("isolates cached settings when the authenticated account changes")
  func isolatesCacheAcrossAccounts() async throws {
    let harness = try makeHarness()
    defer { harness.removeUserDefaults() }

    let firstRefresh = Task {
      await harness.settings.refresh(reason: .authenticatedScene)
    }
    await harness.fetcher.waitForCalls(1)
    await harness.fetcher.succeed(serverSettings(mode: .none, silent: true))
    await firstRefresh.value
    #expect(harness.settings.notification.mode == .none)

    harness.account.userID = 2
    let secondRefresh = Task {
      await harness.settings.refresh(reason: .authenticatedScene)
    }
    await harness.fetcher.waitForCalls(2)
    #expect(harness.settings.notification.mode == .all)
    await harness.fetcher.fail()
    await secondRefresh.value
    #expect(harness.settings.notification.mode == .all)

    harness.account.userID = 1
    let restoredRefresh = Task {
      await harness.settings.refresh(reason: .authenticatedScene)
    }
    await harness.fetcher.waitForCalls(3)
    #expect(harness.settings.notification.mode == .none)
    await harness.fetcher.fail()
    await restoredRefresh.value
    #expect(harness.settings.notification.mode == .none)
  }

  @Test("retries a failed local save on the next refresh trigger")
  func retriesFailedLocalSave() async throws {
    let harness = try makeHarness(controlledSaves: true)
    defer { harness.removeUserDefaults() }

    harness.settings.notification.mode = .onlyMentions
    await harness.saver.waitForCalls(1)
    await harness.saver.fail()

    let refresh = Task {
      await harness.settings.refresh(reason: .notificationPresentation)
    }
    await harness.saver.waitForCalls(2)
    let fetchCountWhilePending = await harness.fetcher.callCount
    #expect(fetchCountWhilePending == 0)
    await harness.saver.succeed()

    await harness.fetcher.waitForCalls(1)
    await harness.fetcher.succeed(serverSettings(mode: .onlyMentions))
    await refresh.value

    #expect(harness.settings.notification.mode == .onlyMentions)
  }

  @Test("a refresh started with a local edit flushes the edited value")
  func immediateRefreshFlushesEditedValue() async throws {
    let harness = try makeHarness(controlledSaves: true)
    defer { harness.removeUserDefaults() }

    harness.settings.notification.mode = .none
    let refresh = Task {
      await harness.settings.refresh(reason: .notificationPresentation)
    }

    await harness.saver.waitForCalls(1)
    let saved = try #require(await harness.saver.savedValues.first)
    #expect(saved.notificationSettings.mode == .none)
    await harness.saver.succeed()
    await harness.fetcher.waitForCalls(1)
    await harness.fetcher.succeed(serverSettings(mode: .none))
    await refresh.value

    #expect(harness.settings.notification.mode == .none)
    #expect(await harness.saver.callCount == 1)
  }

  @Test("keeps a pending local edit ahead of a live server update")
  func keepsPendingLocalEditAheadOfLiveUpdate() async throws {
    let harness = try makeHarness(controlledSaves: true)
    defer { harness.removeUserDefaults() }

    harness.settings.notification.mode = .none
    await harness.saver.waitForCalls(1)

    harness.settings.updateFromServer(.with {
      $0.notificationSettings = .with { $0.mode = .all }
    })
    #expect(harness.settings.notification.mode == .none)

    let refresh = Task {
      await harness.settings.refresh(reason: .notificationPresentation)
    }
    await harness.saver.succeed()
    await harness.fetcher.waitForCalls(1)
    await harness.fetcher.succeed(serverSettings(mode: .none))
    await refresh.value

    #expect(harness.settings.notification.mode == .none)
  }

  @Test("restores and retries an unsynced local edit after relaunch")
  func restoresPendingEditAfterRelaunch() async throws {
    let suiteName = "INUserSettingsRefreshTests.\(UUID().uuidString)"
    let userDefaults = try #require(UserDefaults(suiteName: suiteName))
    defer { userDefaults.removePersistentDomain(forName: suiteName) }

    let account = UserSettingsTestAccount(userID: 1)
    let firstFetcher = ControlledUserSettingsFetcher()
    let firstSaver = ControlledUserSettingsSaver(isControlled: true)
    let first = makeSettings(userDefaults, account: account, fetcher: firstFetcher, saver: firstSaver)

    first.notification.mode = .none
    await firstSaver.waitForCalls(1)
    await firstSaver.fail()
    #expect(first.notification.mode == .none)

    let secondFetcher = ControlledUserSettingsFetcher()
    let secondSaver = ControlledUserSettingsSaver(isControlled: true)
    let second = makeSettings(userDefaults, account: account, fetcher: secondFetcher, saver: secondSaver)
    #expect(second.notification.mode == .none)

    let secondRefresh = Task {
      await second.refresh(reason: .authenticatedScene)
    }
    await secondSaver.waitForCalls(1)
    let secondFetchCountWhilePending = await secondFetcher.callCount
    #expect(secondFetchCountWhilePending == 0)
    await secondSaver.succeed()
    await secondFetcher.waitForCalls(1)
    await secondFetcher.succeed(serverSettings(mode: .none))
    await secondRefresh.value

    let thirdFetcher = ControlledUserSettingsFetcher()
    let thirdSaver = ControlledUserSettingsSaver(isControlled: true)
    let third = makeSettings(userDefaults, account: account, fetcher: thirdFetcher, saver: thirdSaver)
    #expect(third.notification.mode == .none)

    let thirdRefresh = Task {
      await third.refresh(reason: .authenticatedScene)
    }
    await thirdFetcher.waitForCalls(1)
    let thirdSaveCount = await thirdSaver.callCount
    #expect(thirdSaveCount == 0)
    await thirdFetcher.succeed(serverSettings(mode: .all))
    await thirdRefresh.value

    #expect(third.notification.mode == .all)
  }

  @Test("migrates the per-section cache and its unsaved edit from earlier versions")
  func migratesLegacyCache() async throws {
    let suiteName = "INUserSettingsRefreshTests.\(UUID().uuidString)"
    let userDefaults = try #require(UserDefaults(suiteName: suiteName))
    defer { userDefaults.removePersistentDomain(forName: suiteName) }

    let synced = NotificationSettingsManager()
    synced.mode = .mentions
    userDefaults.set(try JSONEncoder().encode(synced), forKey: "notificationSettings.account.1")
    userDefaults.set(
      try JSONEncoder().encode(PrivacySettingsManager(appearInGlobalSearch: false)),
      forKey: "privacySettings.account.1"
    )
    let edited = NotificationSettingsManager()
    edited.mode = .mentions
    edited.silent = true
    userDefaults.set(try JSONEncoder().encode(edited), forKey: "notificationSettings.pending.account.1")

    let account = UserSettingsTestAccount(userID: 1)
    let saver = ControlledUserSettingsSaver(isControlled: true)
    let settings = makeSettings(userDefaults, account: account, fetcher: ControlledUserSettingsFetcher(), saver: saver)
    #expect(settings.notification.mode == .mentions)
    #expect(settings.notification.silent)
    #expect(!settings.privacy.appearInGlobalSearch)
    #expect(userDefaults.data(forKey: "notificationSettings.pending.account.1") == nil)
    #expect(userDefaults.data(forKey: "privacySettings.account.1") == nil)

    await saver.waitForCalls(1)
    let saved = try #require(await saver.savedValues.last)
    #expect(saved.notificationSettings.silent)
    #expect(!saved.hasPrivacySettings)
    await saver.succeed()
  }

  // MARK: - Helpers

  private func serverSettings(
    mode: InlineProtocol.NotificationSettings.Mode,
    silent: Bool = false
  ) -> InlineProtocol.UserSettings {
    .with {
      $0.notificationSettings = .with {
        $0.mode = mode
        $0.silent = silent
        $0.disableDmNotifications = mode == .onlyMentions
      }
    }
  }

  private func settle() async {
    for _ in 0 ..< 20 {
      await Task.yield()
    }
  }

  private func makeSettings(
    _ userDefaults: UserDefaults,
    account: UserSettingsTestAccount,
    fetcher: ControlledUserSettingsFetcher,
    saver: ControlledUserSettingsSaver,
    retryDelays: [Duration] = [.seconds(60)]
  ) -> INUserSettings {
    INUserSettings(
      userDefaults: userDefaults,
      currentUserID: { account.userID },
      fetchUserSettings: { try await fetcher.fetch() },
      saveUserSettings: { try await saver.save($0) },
      retryDelays: retryDelays
    )
  }

  private func makeHarness(
    cachedMode: NotificationMode? = nil,
    controlledSaves: Bool = false,
    retryDelays: [Duration] = [.seconds(60)]
  ) throws -> UserSettingsRefreshHarness {
    let suiteName = "INUserSettingsRefreshTests.\(UUID().uuidString)"
    let userDefaults = try #require(UserDefaults(suiteName: suiteName))

    if let cachedMode {
      // The device-wide cache from before per-account settings.
      let cachedSettings = NotificationSettingsManager()
      cachedSettings.mode = cachedMode
      let data = try JSONEncoder().encode(cachedSettings)
      userDefaults.set(data, forKey: "notificationSettings")
    }

    let account = UserSettingsTestAccount(userID: 1)
    let fetcher = ControlledUserSettingsFetcher()
    let saver = ControlledUserSettingsSaver(isControlled: controlledSaves)
    let settings = makeSettings(userDefaults, account: account, fetcher: fetcher, saver: saver, retryDelays: retryDelays)

    return UserSettingsRefreshHarness(
      settings: settings,
      account: account,
      fetcher: fetcher,
      saver: saver,
      userDefaults: userDefaults,
      suiteName: suiteName
    )
  }
}

@MainActor
private struct UserSettingsRefreshHarness {
  let settings: INUserSettings
  let account: UserSettingsTestAccount
  let fetcher: ControlledUserSettingsFetcher
  let saver: ControlledUserSettingsSaver
  let userDefaults: UserDefaults
  let suiteName: String

  func removeUserDefaults() {
    userDefaults.removePersistentDomain(forName: suiteName)
  }
}

@MainActor
private final class UserSettingsTestAccount {
  var userID: Int64?

  init(userID: Int64?) {
    self.userID = userID
  }
}

private actor ControlledUserSettingsFetcher {
  private typealias FetchContinuation = CheckedContinuation<InlineProtocol.UserSettings, any Error>
  private typealias CallWaiter = (count: Int, continuation: CheckedContinuation<Void, Never>)

  private var continuations: [FetchContinuation] = []
  private var callWaiters: [CallWaiter] = []
  private(set) var callCount = 0

  func fetch() async throws -> InlineProtocol.UserSettings {
    callCount += 1
    resumeReadyCallWaiters()
    return try await withCheckedThrowingContinuation { continuation in
      continuations.append(continuation)
    }
  }

  func waitForCalls(_ count: Int) async {
    guard callCount < count else { return }
    await withCheckedContinuation { continuation in
      callWaiters.append((count, continuation))
    }
  }

  func succeed(_ settings: InlineProtocol.UserSettings) {
    continuations.removeFirst().resume(returning: settings)
  }

  func fail() {
    continuations.removeFirst().resume(throwing: UserSettingsTestError.fetchFailed)
  }

  private func resumeReadyCallWaiters() {
    let ready = callWaiters.filter { $0.count <= callCount }
    callWaiters.removeAll { $0.count <= callCount }
    for waiter in ready {
      waiter.continuation.resume()
    }
  }
}

private actor ControlledUserSettingsSaver {
  private typealias SaveContinuation = CheckedContinuation<Void, any Error>
  private typealias CallWaiter = (count: Int, continuation: CheckedContinuation<Void, Never>)

  private let isControlled: Bool
  private var continuations: [SaveContinuation] = []
  private var callWaiters: [CallWaiter] = []
  private(set) var callCount = 0
  private(set) var savedValues: [InlineProtocol.UserSettings] = []

  init(isControlled: Bool) {
    self.isControlled = isControlled
  }

  func save(_ settings: InlineProtocol.UserSettings) async throws {
    savedValues.append(settings)
    callCount += 1
    resumeReadyCallWaiters()
    guard isControlled else { return }

    try await withCheckedThrowingContinuation { continuation in
      continuations.append(continuation)
    }
  }

  func waitForCalls(_ count: Int) async {
    guard callCount < count else { return }
    await withCheckedContinuation { continuation in
      callWaiters.append((count, continuation))
    }
  }

  func succeed() {
    continuations.removeFirst().resume()
  }

  func fail() {
    continuations.removeFirst().resume(throwing: UserSettingsTestError.saveFailed)
  }

  private func resumeReadyCallWaiters() {
    let ready = callWaiters.filter { $0.count <= callCount }
    callWaiters.removeAll { $0.count <= callCount }
    for waiter in ready {
      waiter.continuation.resume()
    }
  }
}

private enum UserSettingsTestError: Error {
  case fetchFailed
  case saveFailed
}
