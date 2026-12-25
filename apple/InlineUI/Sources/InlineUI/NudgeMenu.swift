#if os(iOS)
import InlineKit
import SwiftUI
import UIKit

/// Nudge and Urgent Nudge as menu items. Urgent Nudge only asks to be confirmed; pair this with
/// `urgentNudgeConfirmation` on the view that owns the menu.
public struct NudgeMenuItems: View {
  public enum Layout {
    /// Two tiles side by side, for the top of a long menu.
    case tiles
    case rows
  }

  private let layout: Layout
  private let peer: Peer
  private let chatId: Int64?
  @Binding private var isConfirmingUrgent: Bool
  @State private var sender = NudgeSender()

  public init(_ layout: Layout, peer: Peer, chatId: Int64?, isConfirmingUrgent: Binding<Bool>) {
    self.layout = layout
    self.peer = peer
    self.chatId = chatId
    _isConfirmingUrgent = isConfirmingUrgent
  }

  public var body: some View {
    switch layout {
    case .tiles:
      ControlGroup {
        nudge
        Button("Urgent…", systemImage: NudgeButtonState.urgentNudgeIconName, role: .destructive, action: confirmUrgent)
      }
      .controlGroupStyle(.menu)
    case .rows:
      nudge
      Button(
        "Urgent Nudge…",
        systemImage: NudgeButtonState.urgentNudgeIconName,
        role: .destructive,
        action: confirmUrgent
      )
    }
  }

  private var nudge: some View {
    Button("Nudge", systemImage: NudgeButtonState.nudgeIconName) {
      UIImpactFeedbackGenerator(style: .light).impactOccurred()
      sender.send(.regular, peer: peer, chatId: chatId)
    }
  }

  private func confirmUrgent() {
    UINotificationFeedbackGenerator().notificationOccurred(.warning)
    isConfirmingUrgent = true
  }
}

public extension View {
  /// Asks before sending an Urgent Nudge, in a popover from this view.
  func urgentNudgeConfirmation(isPresented: Binding<Bool>, peer: Peer, chatId: Int64?) -> some View {
    modifier(UrgentNudgeConfirmationModifier(isPresented: isPresented, peer: peer, chatId: chatId))
  }

  /// In a DM with a person, holding this view offers Nudge, Urgent Nudge and Chat Info.
  @ViewBuilder
  func nudgeHoldMenu(
    peer: Peer,
    chatId: Int64?,
    previewShape: some Shape,
    openChatInfo: @escaping () -> Void
  ) -> some View {
    if NudgeAvailability.isOffered(for: peer) {
      modifier(NudgeHoldMenuModifier(
        peer: peer,
        chatId: chatId,
        previewShape: previewShape,
        openChatInfo: openChatInfo
      ))
    } else {
      self
    }
  }
}

private struct UrgentNudgeConfirmationModifier: ViewModifier {
  @Binding var isPresented: Bool
  let peer: Peer
  let chatId: Int64?
  @State private var sender = NudgeSender()

  func body(content: Content) -> some View {
    content.popover(isPresented: $isPresented, arrowEdge: .top) {
      UrgentNudgeConfirmationView(isSending: sender.isSending) {
        isPresented = false
        sender.send(.urgent, peer: peer, chatId: chatId)
      }
      // In dark the chat's toolbar is tinted white, and so was this popover's button, under white text.
      .tint(.blue)
      .presentationCompactAdaptation(.popover)
    }
  }
}

private struct NudgeHoldMenuModifier<PreviewShape: Shape>: ViewModifier {
  let peer: Peer
  let chatId: Int64?
  let previewShape: PreviewShape
  let openChatInfo: () -> Void
  @State private var isConfirmingUrgent = false

  func body(content: Content) -> some View {
    content
      .contentShape(.contextMenuPreview, previewShape)
      .contextMenu {
        NudgeMenuItems(.rows, peer: peer, chatId: chatId, isConfirmingUrgent: $isConfirmingUrgent)
        Divider()
        Button("Chat Info", systemImage: "info.circle", action: openChatInfo)
      }
      .urgentNudgeConfirmation(isPresented: $isConfirmingUrgent, peer: peer, chatId: chatId)
  }
}
#endif
