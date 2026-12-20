import InlineKit
import Logger
import RealtimeV2
import SwiftUI

struct ResetLocalDataSettingsSection: View {
  @Environment(\.realtimeV2) private var realtimeV2

  @State private var isResetting = false
  @State private var showConfirmation = false
  @State private var resetError: Error?
  @State private var showError = false

  var body: some View {
    Section {
      Button {
        showConfirmation = true
      } label: {
        SettingsItem(
          icon: "arrow.counterclockwise.circle.fill",
          iconColor: .red,
          title: String(localized: "Reset Local Data")
        ) {
          if isResetting {
            ProgressView()
              .padding(.trailing, 8)
          }
        }
      }
      .disabled(isResetting)
    } header: {
      Text("Recovery")
    } footer: {
      Text(
        "Last resort before reinstalling Inline. Clears this device’s database, sync state, pending actions, and downloads, then reloads your account from the server."
      )
    }
    .confirmationDialog(
      "Reset All Local Data?",
      isPresented: $showConfirmation,
      titleVisibility: .visible
    ) {
      Button("Reset Local Data", role: .destructive, action: resetLocalData)
      Button("Cancel", role: .cancel) {}
    } message: {
      Text(
        "Your Inline account and server data will not be deleted. Pending offline actions and drafts on this device will be discarded."
      )
    }
    .alert("Couldn’t Reset Local Data", isPresented: $showError, presenting: resetError) { _ in
      Button("OK", role: .cancel) {}
    } message: { error in
      Text(error.localizedDescription)
    }
  }

  private func resetLocalData() {
    guard !isResetting else { return }
    isResetting = true

    Task { @MainActor in
      do {
        try await LocalDataResetPerformer.perform(realtimeV2: realtimeV2)
        NotificationCenter.default.post(name: .localDataCleared, object: nil)
        ToastManager.shared.showToast(
          String(localized: "Local data reset"),
          description: String(localized: "Inline is reloading from the server."),
          type: .success,
          systemImage: "arrow.clockwise"
        )
      } catch {
        resetError = error
        showError = true
      }
      isResetting = false
    }
  }
}

@MainActor
private enum LocalDataResetPerformer {
  private static let log = Log.scoped("LocalDataReset")

  static func perform(realtimeV2: RealtimeV2) async throws {
    SharedAudioPlayer.shared.beginLocalDataMaintenance()
    defer { SharedAudioPlayer.shared.endLocalDataMaintenance() }
    await ReservedChatIDPool.shared.pauseAndDrain()
    await realtimeV2.loggedOut()
    // The chats come back from the server; keep their Siri donations through the clear.
    await IntentDonationCoordinator.suspend()

    do {
      await FileUploader.shared.cancelAll()
      await FileNativeUploadStagingStore.shared.removeAll()
      await FileCache.shared.cancelAllDownloads()
      await FileDownloader.shared.resetSession()
      NotionTaskService.shared.resetSession()
      await Drafts2.shared.resetForAccountChange()
      await Transactions.shared.clearAllAndWait()
      await AgentConfigurationCatalogStore.shared.clear()
      await MainActor.run {
        AgentWorkStateStore.shared.removeAll()
        AgentGrantStore.shared.removeAll()
        MessageFormDraftStore.shared.reset()
        MediaPlaybackPositionStore.shared.reset()
        PeerBotCommandsStore.shared.clear()
      }
      ObjectCache.shared.clear()

      do {
        try await FileCache.shared.clearCache()
        await ImagePrefetcher.shared.clearCache()
      } catch {
        log.error("Media cleanup failed during local-data reset", error: error)
      }

      do {
        try await AppDataUpdater.shared.clearSharedData()
      } catch {
        log.error("Shared-data cleanup failed during local-data reset", error: error)
      }

      try AppDatabase.clearDB()
    } catch {
      await resumeAccountWork(realtimeV2: realtimeV2)
      throw error
    }

    await resumeAccountWork(realtimeV2: realtimeV2)
  }

  private static func resumeAccountWork(realtimeV2: RealtimeV2) async {
    // clearSharedData() turned widget, share-sheet and Spotlight updates off.
    await AppDataUpdater.shared.resumeSharedDataUpdates()
    IntentDonationCoordinator.resume()
    await realtimeV2.resumeAfterLocalDataReset()
    await ReservedChatIDPool.shared.resume(realtimeV2: realtimeV2)
  }
}
