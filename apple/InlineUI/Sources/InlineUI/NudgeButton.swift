import GRDB
import InlineKit
import Logger
import SwiftUI

#if os(macOS)
import AppKit
#endif

/// Where Nudge and Urgent Nudge are offered: in a direct message with a person, never with a bot.
/// The iPhone menus and the Mac toolbar button all ask here.
@MainActor
public enum NudgeAvailability {
  /// The object cache answers on the first frame, so a chat opens with its controls already right.
  public static func isOffered(for peer: Peer) -> Bool {
    guard let userId = peer.asUserId() else { return false }
    return isOffered(to: ObjectCache.shared.getUser(id: userId)?.user)
  }

  /// Someone this device has no record of yet counts as a person.
  static func isOffered(to user: User?) -> Bool {
    user?.bot != true
  }
}

/// Sends Nudges for a chat, one at a time.
@MainActor
@Observable
final class NudgeSender {
  enum Kind {
    case regular
    case urgent

    var text: String {
      switch self {
      case .regular: NudgeButtonState.nudgeText
      case .urgent: NudgeButtonState.urgentNudgeText
      }
    }
  }

  @ObservationIgnored private let log = Log.scoped("NudgeSender")
  private(set) var isSending = false

  func send(_ kind: Kind, peer: Peer, chatId: Int64?) {
    guard !isSending else { return }

    isSending = true

    Task {
      defer { isSending = false }

      guard let resolvedChatId = await resolveChatId(chatId, peer: peer) else {
        log.error("Unable to resolve chatId for nudge for peer \(peer)")
        return
      }

      do {
        _ = try await Api.realtime.send(
          .sendMessage(
            text: kind.text,
            peerId: peer,
            chatId: resolvedChatId,
            replyToMsgId: nil,
            isSticker: nil,
            isNudge: true,
            entities: nil,
            sendMode: nil
          )
        )
      } catch {
        log.error("Failed to send nudge", error: error)
      }
    }
  }

  private func resolveChatId(_ chatId: Int64?, peer: Peer) async -> Int64? {
    if let chatId, chatId > 0 {
      return chatId
    }

    do {
      return try await AppDatabase.shared.dbWriter.read { db in
        let dialogId = Dialog.getDialogId(peerId: peer)
        let dialog = try Dialog.fetchOne(db, id: dialogId)
        return dialog?.chatId
      }
    } catch {
      log.error("Failed to resolve chatId", error: error)
      return nil
    }
  }
}

#if os(macOS)
/// Native toolbar control that sends a regular Nudge on tap and reveals Urgent Nudge on hold.
public struct NudgeButton: View {
  public let peer: Peer
  public let chatId: Int64?
  @State private var sender = NudgeSender()

  public init(
    peer: Peer,
    chatId: Int64? = nil
  ) {
    self.peer = peer
    self.chatId = chatId
  }

  public var body: some View {
    MacNudgeToolbarButton(
      isSending: sender.isSending,
      onNudge: {
        NSHapticFeedbackManager.defaultPerformer.perform(.alignment, performanceTime: .now)
        sender.send(.regular, peer: peer, chatId: chatId)
      },
      onHoldCompleted: {
        NSHapticFeedbackManager.defaultPerformer.perform(.levelChange, performanceTime: .now)
      },
      onSendUrgentNudge: {
        sender.send(.urgent, peer: peer, chatId: chatId)
      }
    )
  }
}

private struct MacNudgeToolbarButton: View {
  let isSending: Bool
  let onNudge: () -> Void
  let onHoldCompleted: () -> Void
  let onSendUrgentNudge: () -> Void

  @State private var holdProgress: CGFloat = 0
  @State private var suppressNextTap = false
  @State private var isUrgentConfirmationPresented = false

  var body: some View {
    Button {
      if suppressNextTap {
        suppressNextTap = false
      } else {
        onNudge()
      }
    } label: {
      Image(systemName: NudgeButtonState.nudgeIconName)
        .font(.system(size: 16, weight: .regular))
        .imageScale(.medium)
    }
    .overlay {
      NudgeHoldProgressRing(progress: holdProgress, size: 26, lineWidth: 2)
        .allowsHitTesting(false)
    }
    .modifier(
      NudgeHoldGestureModifier(
        progress: $holdProgress,
        suppressNextTap: $suppressNextTap,
        isConfirmationPresented: $isUrgentConfirmationPresented,
        isDisabled: isSending,
        holdDuration: NudgeButtonState.macOSHoldDuration,
        onCompleted: onHoldCompleted
      )
    )
    .popover(isPresented: $isUrgentConfirmationPresented, arrowEdge: .top) {
      UrgentNudgeConfirmationView(
        isSending: isSending,
        onSend: {
          isUrgentConfirmationPresented = false
          onSendUrgentNudge()
        }
      )
      .presentationCompactAdaptation(.popover)
      .presentationSizing(.fitted)
    }
    .accessibilityLabel("Send Nudge")
    .accessibilityHint("Press to send a Nudge. Press and hold for Urgent Nudge.")
    .accessibilityAction(named: "Urgent Nudge") {
      onHoldCompleted()
      isUrgentConfirmationPresented = true
    }
    .help("Send Nudge. Hold for Urgent Nudge.")
    .disabled(isSending)
  }
}

private struct NudgeHoldGestureModifier: ViewModifier {
  @Binding var progress: CGFloat
  @Binding var suppressNextTap: Bool
  @Binding var isConfirmationPresented: Bool

  let isDisabled: Bool
  let holdDuration: TimeInterval
  let onCompleted: () -> Void

  @State private var holdTask: Task<Void, Never>?
  @State private var isPressing = false
  @State private var completedCurrentHold = false
  @State private var cancelledCurrentHold = false

  func body(content: Content) -> some View {
    content
      .simultaneousGesture(
        DragGesture(minimumDistance: 0)
          .onChanged(updatePressing)
          .onEnded { _ in endPress() }
      )
      .onDisappear {
        cancelPress()
      }
      .onChange(of: isDisabled) { _, disabled in
        if disabled {
          cancelPress()
        }
      }
  }

  private func updatePressing(_ value: DragGesture.Value) {
    guard !isDisabled, !cancelledCurrentHold, !completedCurrentHold else { return }

    let distance = hypot(value.translation.width, value.translation.height)
    guard distance <= NudgeButtonState.maximumHoldMovement else {
      cancelPress(cancelledUntilRelease: true)
      return
    }

    guard !isPressing else { return }
    beginPress()
  }

  private func beginPress() {
    isPressing = true
    completedCurrentHold = false
    cancelledCurrentHold = false
    withAnimation(.linear(duration: holdDuration)) {
      progress = 1
    }

    holdTask?.cancel()
    holdTask = Task { @MainActor in
      try? await Task.sleep(for: .seconds(holdDuration))
      guard !Task.isCancelled, isPressing else { return }
      completeHold()
    }
  }

  private func completeHold() {
    guard !isDisabled, isPressing, !completedCurrentHold else { return }
    holdTask = nil
    completedCurrentHold = true
    suppressNextTap = true
    resetProgress()
    onCompleted()
    isConfirmationPresented = true
  }

  private func endPress() {
    holdTask?.cancel()
    holdTask = nil
    isPressing = false
    cancelledCurrentHold = false
    let releaseState = NudgeButtonState.releaseState(completed: completedCurrentHold)
    completedCurrentHold = releaseState.completedCurrentHold
    suppressNextTap = releaseState.suppressNextTap
    resetProgress()
  }

  private func cancelPress(cancelledUntilRelease: Bool = false) {
    holdTask?.cancel()
    holdTask = nil
    isPressing = false
    completedCurrentHold = false
    cancelledCurrentHold = cancelledUntilRelease
    resetProgress()
  }

  private func resetProgress() {
    var transaction = Transaction()
    transaction.disablesAnimations = true
    withTransaction(transaction) {
      progress = 0
    }
  }
}

private struct NudgeHoldProgressRing: View {
  let progress: CGFloat
  let size: CGFloat
  let lineWidth: CGFloat

  var body: some View {
    Circle()
      .trim(from: 0, to: progress)
      .stroke(.red, style: StrokeStyle(lineWidth: lineWidth, lineCap: .round))
      .frame(width: size, height: size)
      .rotationEffect(.degrees(-90))
      .opacity(progress > 0 ? 1 : 0)
      .accessibilityHidden(true)
  }
}
#endif

struct UrgentNudgeConfirmationView: View {
  let isSending: Bool
  let onSend: () -> Void

  var body: some View {
    VStack(spacing: 14) {
      Text(NudgeButtonState.urgentNudgeText)
        .font(.system(size: 48))
        .accessibilityHidden(true)

      Text("Send an Urgent Nudge?")
        .font(.title3.weight(.semibold))

      Text(
        "Urgent Nudge asks Inline to notify them immediately with sound, even when Inline is muted. iOS or macOS settings can still limit delivery."
      )
      .font(.subheadline)
      .foregroundStyle(.secondary)
      .multilineTextAlignment(.center)
      .fixedSize(horizontal: false, vertical: true)

      Text("Available after both of you have sent a message in this chat.")
        .font(.caption)
        .foregroundStyle(.secondary)
        .multilineTextAlignment(.center)

      Button(action: onSend) {
        Label {
          Text("Send Urgent Nudge")
        } icon: {
          Text(NudgeButtonState.urgentNudgeText)
        }
        .font(.headline)
        .frame(maxWidth: .infinity)
      }
      .buttonStyle(.borderedProminent)
      .controlSize(.large)
      .disabled(isSending)
    }
    .padding(20)
    .frame(minWidth: 300, idealWidth: 320, maxWidth: 340)
  }
}

enum NudgeButtonState {
  static let nudgeIconName = "hand.wave"
  static let urgentNudgeIconName = "light.beacon.max"
  static let nudgeText = "👋"
  static let urgentNudgeText = "🚨"
  static let macOSHoldDuration: TimeInterval = 1.2
  static let maximumHoldMovement: CGFloat = 44

  static func releaseState(completed: Bool) -> (suppressNextTap: Bool, completedCurrentHold: Bool) {
    (suppressNextTap: completed, completedCurrentHold: false)
  }
}

#if os(macOS)
#Preview {
  NudgeButton(peer: .user(id: 1))
}
#endif
