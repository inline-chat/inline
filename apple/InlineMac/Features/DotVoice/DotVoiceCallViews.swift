import InlineDotVoice
import InlineGrid
import InlineKit
import SwiftUI

/// Toolbar button that starts a voice call with the Dot in this DM.
struct DotVoiceCallToolbarButton: View {
  let peer: Peer
  let grid: GridRoomService
  private let center = DotVoiceCallCenter.shared

  var body: some View {
    let inGrid = grid.currentSessionRoom != nil
    Button {
      center.start(peer: peer)
    } label: {
      Label("Voice Call", systemImage: "phone")
    }
    .disabled(center.isInCall || inGrid)
    .help(inGrid ? "Leave the Grid call to call the Dot" : "Voice call with this Dot (dev)")
  }
}

/// Shows the call bar in the chat whose Dot is on the call.
struct DotVoiceCallBarHost: View {
  let peer: Peer
  private let center = DotVoiceCallCenter.shared

  var body: some View {
    if let call = center.call(for: peer) {
      DotVoiceCallBar(
        state: call.state,
        isMuted: call.isMuted,
        onToggleMute: { call.isMuted.toggle() },
        onHangUp: { center.hangUp() },
        onClose: { center.dismiss() }
      )
      .padding(.horizontal, 12)
      .padding(.top, 6)
      .transition(.move(edge: .top).combined(with: .opacity))
    }
  }
}
