import InlineKit
import SwiftUI

extension ChatInfoView {
  /// Off and the presets, plus a custom period another client set, with the current one checked.
  var autoDeleteMenu: some View {
    let current = currentChat?.autoDeletePeriod
    let currentPeriod = current ?? 0
    let periods = [0] + ChatAutoDelete.presets + (
      currentPeriod > 0 && !ChatAutoDelete.presets.contains(currentPeriod) ? [currentPeriod] : []
    )
    return Menu {
      Picker("Auto-Delete Messages", selection: Binding(
        get: { currentPeriod },
        set: { selectAutoDelete($0, current: current) }
      )) {
        ForEach(periods, id: \.self) { period in
          Text(ChatAutoDelete.menuTitle(period)).tag(period)
        }
      }
      .pickerStyle(.inline)

      Section {
        Text(ChatAutoDelete.explanation)
      }
    } label: {
      Label("Auto-Delete", systemImage: "timer")
      if let current {
        Text(ChatAutoDelete.label(current))
      }
    }
  }

  var autoDeleteConfirmationPresented: Binding<Bool> {
    Binding(
      get: { pendingAutoDeletePeriod != nil },
      set: { isPresented in
        if !isPresented { pendingAutoDeletePeriod = nil }
      }
    )
  }

  private func selectAutoDelete(_ period: Int, current: Int?) {
    guard period != (current ?? 0) else { return }
    if ChatAutoDelete.needsConfirmation(from: current, to: period) {
      pendingAutoDeletePeriod = period
    } else {
      setAutoDelete(period, scheduled: false)
    }
  }

  /// Turning it on or shortening it deletes history, so it gets Delete History's undo countdown.
  @MainActor
  func setAutoDelete(_ period: Int, scheduled: Bool) {
    let chatId = currentChatId
    guard chatId > 0 else { return }
    let peer = chatItem.peerId
    let previous = currentChat?.autoDeletePeriod
    let send: @MainActor @Sendable () async throws -> Void = {
      _ = try await Api.realtime.send(.setChatAutoDelete(
        peerId: peer,
        chatId: chatId,
        period: Int32(period),
        previousPeriod: previous
      ))
    }
    let showFailure: @MainActor @Sendable (String) -> Void = { message in
      ToastManager.shared.hideToast()
      ToastManager.shared.showToast(message, type: .error, systemImage: "exclamationmark.triangle.fill")
    }

    guard scheduled else {
      Task { @MainActor in
        do {
          try await send()
        } catch {
          showFailure("Failed to change auto-delete")
        }
      }
      return
    }

    DelayedDestructiveActionScheduler.shared.commitAll()
    let token = DelayedDestructiveActionScheduler.shared.schedule(
      action: send,
      onSuccess: {
        ToastManager.shared.hideToast()
        ToastManager.shared.showToast(
          String(localized: "Messages auto-delete after \(ChatAutoDelete.label(period))"),
          type: .success,
          systemImage: "timer"
        )
      },
      onFailure: { _ in
        showFailure("Failed to turn on auto-delete")
      }
    )

    ToastManager.shared.showUndoCountdown("Turning on auto-delete") {
      Task { @MainActor in
        if DelayedDestructiveActionScheduler.shared.cancel(token) {
          ToastManager.shared.hideToast()
          ToastManager.shared.showToast(String(localized: "Auto-delete canceled"), type: .info, systemImage: "arrow.uturn.backward")
        }
      }
    }
  }
}
