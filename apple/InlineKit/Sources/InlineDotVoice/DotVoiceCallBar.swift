import SwiftUI

/// Slim bar shown under a chat's header during a Dot voice call: status or
/// timer, the line being spoken, mute and end. A pure view of the call
/// state, so both apps and the render test share it.
public struct DotVoiceCallBar: View {
  public var state: DotVoiceCallState
  public var isMuted: Bool
  public var onToggleMute: () -> Void
  public var onHangUp: () -> Void
  public var onClose: () -> Void

  public init(
    state: DotVoiceCallState,
    isMuted: Bool,
    onToggleMute: @escaping () -> Void,
    onHangUp: @escaping () -> Void,
    onClose: @escaping () -> Void
  ) {
    self.state = state
    self.isMuted = isMuted
    self.onToggleMute = onToggleMute
    self.onHangUp = onHangUp
    self.onClose = onClose
  }

  public var body: some View {
    HStack(spacing: 10) {
      Image(systemName: state.dotIsSpeaking ? "waveform" : "phone.fill")
        .foregroundStyle(isEnded ? Color.secondary : Color.green)
        .symbolEffect(.variableColor, isActive: state.dotIsSpeaking)
        .frame(width: 16)

      status
        .font(.callout.monospacedDigit())
        .fixedSize()

      Text(caption)
        .font(.callout)
        .foregroundStyle(.secondary)
        .lineLimit(1)
        .truncationMode(.head)
        .frame(maxWidth: .infinity, alignment: .leading)

      if isEnded {
        Button("Close", action: onClose)
      } else {
        Button(action: onToggleMute) {
          Image(systemName: isMuted ? "mic.slash.fill" : "mic.fill")
        }
        .help(isMuted ? "Unmute" : "Mute")
        .disabled(state.phase != .live)

        Button(action: onHangUp) {
          Image(systemName: "phone.down.fill")
            .foregroundStyle(.red)
        }
        .help("End Call")
        .disabled(state.phase == .ending)
      }
    }
    .buttonStyle(.borderless)
    .padding(.horizontal, 12)
    .padding(.vertical, 7)
    .background(.bar, in: RoundedRectangle(cornerRadius: 10))
    .overlay(RoundedRectangle(cornerRadius: 10).strokeBorder(.separator))
  }

  private var isEnded: Bool {
    if case .ended = state.phase { return true }
    return false
  }

  @ViewBuilder
  private var status: some View {
    switch state.phase {
    case .idle, .preparing, .connecting:
      Text("Connecting…")
    case .live:
      if let connectedAt = state.connectedAt {
        Text(timerInterval: connectedAt ... .distantFuture, countsDown: false)
      }
    case .ending:
      Text("Ending…")
    case let .ended(reason):
      Text(Self.title(reason))
    }
  }

  /// The line being spoken, else the last one.
  private var caption: String {
    guard let line = state.transcript.liveLine ?? state.transcript.lines.last else { return "" }
    let who = line.speaker == .dot ? String(localized: "Dot") : String(localized: "You")
    return "\(who): \(line.text)"
  }

  static func title(_ reason: DotVoiceEndReason) -> String {
    switch reason {
    case .hungUp, .remoteClosed: String(localized: "Call ended")
    case let .failed(failure):
      switch failure {
      case .microphoneDenied: String(localized: "Microphone access is off")
      case .connectTimeout: String(localized: "Couldn’t connect")
      case .connectionLost: String(localized: "Connection lost")
      case .signaling: String(localized: "Couldn’t start the call")
      case .peer: String(localized: "Call failed")
      }
    }
  }
}
