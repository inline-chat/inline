import Auth
import Foundation
import InlineProtocol
import RealtimeV2

/// Wrapper
public enum Api {
  public static let realtime: RealtimeV2 = {
    let realtime = RealtimeV2(
      transport: NegotiatingRealtimeTransport(
        auth: Auth.shared.handle,
        rsaPublicKeys: InlineProtocolTrustRoots.production,
        automaticallyUpgradeLegacySession: true,
        transportPreference: .stored(in: .shared)
      ),
      auth: Auth.shared.handle,
      applyUpdates: InlineApplyUpdates(),
      syncStorage: GRDBSyncStorage(),
      persistenceHandler: DefaultTransactionPersistenceHandler(),
      blockerResolver: ChatTransactionBlockerResolver(),
      storageIsReady: { AppDatabase.shared.isPersistent }
    )

    Task(priority: .utility) { @MainActor in
      await FileDownloader.shared.prepareForLaunch()
    }

    Task(priority: .background) {
      await FileNativeUploadStagingStore.shared.pruneStale()
      if let legacy = FileNativeUploadStagingStore.legacySharedRoot {
        await FileNativeUploadStagingStore(root: legacy).pruneStale()
      }
    }

    Task(priority: .utility) {
      // Keep consuming connection events while the import runs, so disconnect
      // cancels old work and rearms one attempt. Ordinary updating/connected
      // cycles must not rescan the database after every incoming message.
      var importTask: Task<Void, Never>?
      // The first connection can come long after launch; sends made meanwhile are still queued.
      let launchedAt = Date()
      defer { importTask?.cancel() }
      for await state in await realtime.connectionStates() {
        guard !Task.isCancelled else { return }
        switch state {
        case .connecting:
          importTask?.cancel()
          importTask = nil
        case .connected:
          Task(priority: .utility) { await DurableUploadCoordinator.shared.retryPendingCancellations() }
          // Once per process: resume media sends a terminated launch left in `.sending`.
          Task(priority: .userInitiated) { @MainActor in
            await PendingSendRecovery.recoverAfterLaunch(launchedAt: launchedAt)
          }
          // Reads made offline or before a relaunch.
          Task(priority: .utility) { await ReadStateSync.shared.resumePending() }
          guard importTask == nil else { continue }
          // What changed while this device was away isn't sent again, and asking sooner fails.
          Task { @MainActor in
            StickerLibraryStore.shared.refresh()
            GifStore.shared.refresh()
          }
          importTask = Task(priority: .utility) {
            // Once per connection: ids expire on the server while an app stays open for days.
            if Auth.shared.handle.isLoggedIn(), AppDatabase.shared.isPersistent {
              await ReservedChatIDPool.shared.scheduleRefill(realtimeV2: realtime)
            }
            await DialogTranslationMigration.importPending(realtime: realtime)
            await UnreadCountValidation.validateServiceCounts(realtime: realtime)
          }
        case .updating:
          break
        }
      }
    }

    return realtime
  }()

  /// Opens the shared persistent-storage boundary for every account-scoped
  /// producer owned by InlineKit. This keeps sidecar database work from racing
  /// ahead of the realtime admission gate after an early-launch promotion.
  public static func admitPersistentStorage() async -> Bool {
    guard await realtime.admitPersistentStorage() else { return false }
    if Auth.shared.handle.isLoggedIn() {
      await ReservedChatIDPool.shared.resume(realtimeV2: realtime)
    }
    return true
  }
}
