#if os(macOS)
import AppKit
import Foundation
@testable import InlineDotVoice
import SwiftUI
import Testing

/// Renders the call bar in every state, light and dark, to PNGs for review.
/// Runs only with `DOT_VOICE_RENDER_DIR` set; headless, no window.
@MainActor
@Suite struct DotVoiceCallBarRenderTests {
  @Test func rendersEveryState() throws {
    guard let dir = ProcessInfo.processInfo.environment["DOT_VOICE_RENDER_DIR"] else { return }
    let folder = URL(fileURLWithPath: dir, isDirectory: true)
    try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)

    for (name, appearance) in [("light", NSAppearance.Name.aqua), ("dark", .darkAqua)] {
      try write(sheet, appearance: appearance, to: folder.appending(path: "dot-voice-bar-states-\(name).png"))
      try write(context, appearance: appearance, to: folder.appending(path: "dot-voice-bar-in-chat-\(name).png"))
    }
  }

  // MARK: Scenes

  private var sheet: some View {
    VStack(alignment: .leading, spacing: 10) {
      ForEach(Array(Self.samples.enumerated()), id: \.offset) { _, sample in
        Text(sample.label).font(.caption).foregroundStyle(.secondary)
        bar(sample.state, muted: sample.muted).frame(width: 520)
          .padding(.bottom, 6)
      }
    }
    .padding(24)
    .background(Color(nsColor: .windowBackgroundColor))
  }

  /// The real bar inside a sketch of the chat (header and messages are drawn
  /// here for context, not taken from the app).
  private var context: some View {
    VStack(spacing: 0) {
      HStack(spacing: 8) {
        Circle().fill(Color.teal.gradient).frame(width: 22, height: 22)
          .overlay(Text("J").font(.caption.bold()).foregroundStyle(.white))
        Text("Jared").font(.headline)
        Spacer()
        Image(systemName: "phone").foregroundStyle(.tertiary)
        Image(systemName: "bell")
        Image(systemName: "ellipsis.circle")
      }
      .foregroundStyle(.secondary)
      .padding(.horizontal, 14)
      .frame(height: 44)
      Divider()
      ZStack(alignment: .top) {
        VStack(alignment: .leading, spacing: 10) {
          Spacer().frame(height: 52)
          bubble("Can you check what's left on the launch list?", mine: true)
          bubble("Three items: pricing page copy, the changelog, and the App Store screenshots.", mine: false)
          Spacer()
        }
        .padding(.horizontal, 14)
        bar(Self.liveDotSpeaking, muted: false)
          .padding(.horizontal, 12)
          .padding(.top, 6)
      }
      .frame(height: 210)
    }
    .frame(width: 560)
    .background(Color(nsColor: .windowBackgroundColor))
  }

  private func bubble(_ text: String, mine: Bool) -> some View {
    HStack {
      if mine { Spacer(minLength: 80) }
      Text(text)
        .font(.body)
        .padding(.horizontal, 10).padding(.vertical, 6)
        .background(mine ? Color.accentColor.opacity(0.85) : Color.secondary.opacity(0.15),
                    in: RoundedRectangle(cornerRadius: 12))
        .foregroundStyle(mine ? Color.white : Color.primary)
      if !mine { Spacer(minLength: 80) }
    }
  }

  private func bar(_ state: DotVoiceCallState, muted: Bool) -> some View {
    DotVoiceCallBar(state: state, isMuted: muted, onToggleMute: {}, onHangUp: {}, onClose: {})
  }

  // MARK: States

  private struct Sample {
    var label: String
    var state: DotVoiceCallState
    var muted = false
  }

  private static let connectedAt = Date().addingTimeInterval(-42)

  private static func live(_ events: [DotVoiceEvent]) -> DotVoiceCallState {
    var state = DotVoiceCallState()
    state.apply(.start)
    state.apply(.offerReady)
    state.apply(.peerConnected, now: connectedAt)
    state.apply(.event(.sessionStarted(sessionID: nil)), now: connectedAt)
    for event in events {
      state.apply(.event(event))
    }
    return state
  }

  private static let you = DotVoiceTurn(id: "u1", speaker: .you, transcript: " What's left on the launch list?", startMs: 0, endMs: 1800)

  private static var liveDotSpeaking: DotVoiceCallState {
    live([
      .turnDone(you),
      .turnCreated(DotVoiceTurn(id: "a1", speaker: .dot, transcript: " Three things: the pricing page copy, the changelog", startMs: 3100, endMs: nil)),
    ])
  }

  private static var samples: [Sample] {
    var connecting = DotVoiceCallState()
    connecting.apply(.start)
    connecting.apply(.offerReady)

    let youSpeaking = live([.turnCreated(DotVoiceTurn(id: "u2", speaker: .you, transcript: " And who owns the screenshots", startMs: 0, endMs: nil))])

    var ending = liveDotSpeaking
    ending.apply(.hangUp)

    var ended = live([.turnDone(you), .turnDone(DotVoiceTurn(id: "a1", speaker: .dot, transcript: " Three things. Anything else?", startMs: 3100, endMs: 5200))])
    ended.apply(.hangUp)
    ended.apply(.stopped)

    var micDenied = DotVoiceCallState()
    micDenied.apply(.start)
    micDenied.apply(.fail(.microphoneDenied))

    var timedOut = connecting
    timedOut.apply(.connectTimedOut)

    var lost = liveDotSpeaking
    lost.apply(.peerFailed)

    return [
      Sample(label: "Connecting", state: connecting),
      Sample(label: "Live · Dot speaking", state: liveDotSpeaking),
      Sample(label: "Live · you speaking", state: youSpeaking),
      Sample(label: "Live · muted (after your last line)", state: live([.turnDone(you)]), muted: true),
      Sample(label: "Ending", state: ending),
      Sample(label: "Ended", state: ended),
      Sample(label: "Failed · no microphone access", state: micDenied),
      Sample(label: "Failed · couldn't connect", state: timedOut),
      Sample(label: "Failed · connection lost", state: lost),
    ]
  }

  // MARK: Rendering

  /// Draws through an `NSHostingView` in a window that is never shown, so
  /// AppKit-backed controls (buttons) render; `ImageRenderer` can't draw them.
  private func write(_ view: some View, appearance: NSAppearance.Name, to url: URL) throws {
    let host = NSHostingView(rootView: view)
    host.appearance = NSAppearance(named: appearance)
    let size = host.fittingSize
    let window = NSWindow(
      contentRect: NSRect(origin: .zero, size: size),
      styleMask: [.borderless],
      backing: .buffered,
      defer: false
    )
    window.appearance = NSAppearance(named: appearance)
    window.backingType = .buffered
    window.contentView = host
    host.frame = NSRect(origin: .zero, size: size)
    host.layoutSubtreeIfNeeded()
    let rep = try #require(host.bitmapImageRepForCachingDisplay(in: host.bounds))
    host.cacheDisplay(in: host.bounds, to: rep)
    let png = try #require(rep.representation(using: .png, properties: [:]))
    try png.write(to: url)
    window.contentView = nil
  }
}
#endif
