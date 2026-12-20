@testable import InlineIOS
@testable import InlineKit
import Foundation
import InlineProtocol
import InlineUI
import Testing
import UIKit

/// Voice messages in the real message view.
@Suite("Voice message rows", .serialized)
@MainActor
struct VoiceMessageRowTests {
  /// Speech: short loud runs between quiet gaps.
  private static let levels: Data = {
    var levels = Data()
    for slot in 0 ..< 96 {
      let isQuiet = slot / 7 % 3 == 0
      let level: Int = isQuiet ? 30 + slot % 9 : 110 + slot * 37 % 130
      levels.append(UInt8(level))
    }
    return levels
  }()

  private static func voice(_ id: Int64, seconds: Int32, caption: String? = nil, outgoing: Bool) -> FullMessage {
    var message = NextMessageViewDeviceTests.message(id, "", outgoing: outgoing, reactions: 0)
    message.message.text = caption
    var voice = Client_MessageVoiceContent()
    voice.voiceID = id
    voice.duration = seconds
    voice.mimeType = "audio/wav"
    voice.waveform = levels
    var payload = Client_MessageContentPayload()
    payload.voice = voice
    message.message.contentPayload = payload
    return message
  }

  private static func voiceView(in view: UIView) -> VoiceMessageView? {
    if let voice = view as? VoiceMessageView { return voice }
    return view.subviews.lazy.compactMap { voiceView(in: $0) }.first
  }

  private static func hosted(in view: UIView) -> [String] {
    let name = String(describing: type(of: view))
    return (name.contains("Hosting") ? [name] : []) + view.subviews.flatMap { hosted(in: $0) }
  }

  /// Loads a silent file for the message, paused, as if it had been played.
  private static func load(_ message: FullMessage) async throws {
    let rate: UInt32 = 8_000, bytes = rate * 12 * 2
    var data = Data()
    func little(_ value: some FixedWidthInteger) { withUnsafeBytes(of: value.littleEndian) { data.append(contentsOf: $0) } }
    data.append(contentsOf: "RIFF".utf8); little(bytes + 36); data.append(contentsOf: "WAVEfmt ".utf8); little(UInt32(16))
    little(UInt16(1)); little(UInt16(1)); little(rate); little(rate * 2); little(UInt16(2)); little(UInt16(16))
    data.append(contentsOf: "data".utf8); little(bytes); data.append(Data(count: Int(bytes)))
    let url = FileManager.default.temporaryDirectory.appendingPathComponent("voice-row-\(UUID().uuidString).wav")
    try data.write(to: url)
    let id = message.message.messageId, chat = message.message.chatId
    try AudioPlaybackCenter.shared.prepare(
      fileURL: url,
      item: AudioPlaybackItem(kind: .voice, chatId: chat, messageId: id, mediaId: id),
      presentation: AudioPlaybackPresentation(
        display: AudioPlaybackDisplay(title: "Voice message", parentTitle: nil, senderName: "Ava"),
        openTarget: AudioPlaybackOpenTarget(peer: .user(id: 9_018), chatId: chat, messageId: id)
      )
    )
    _ = AudioPlaybackCenter.shared.seek(toTime: 5)
    for _ in 0 ..< 40 where SharedAudioPlayer.shared.state.item?.mediaId != id {
      try await Task.sleep(for: .milliseconds(50))
    }
  }

  @Test("A sideways drag scrubs the loaded voice message only, and no voice row hosts SwiftUI")
  func scrubbing() async throws {
    let stage = try NextMessageViewDeviceTests.Stage()
    defer { stage.close(); AudioPlaybackCenter.shared.close() }
    let width = stage.window.bounds.width
    let messages = [Self.voice(7_101, seconds: 12, outgoing: false), Self.voice(7_102, seconds: 12, outgoing: true)]
    try await Self.load(messages[0])
    for (index, message) in messages.enumerated() {
      let (view, _) = stage.render(message, width: width, category: .large)
      try await Task.sleep(for: .milliseconds(100))
      let voice = try #require(Self.voiceView(in: view))
      let waveform = voice.convert(CGPoint(x: voice.bounds.midX, y: voice.bounds.midY), to: view)
      #expect(view.scrollsHorizontally(at: waveform) == (index == 0))
      let button = voice.convert(CGPoint(x: 10, y: voice.bounds.midY), to: view)
      #expect(!view.scrollsHorizontally(at: button))
      #expect(Self.hosted(in: view).isEmpty)
      view.removeFromSuperview()
    }
  }

  @Test("Voice rows render natively", arguments: [UIUserInterfaceStyle.light, .dark])
  func sheet(style: UIUserInterfaceStyle) async throws {
    let stage = try NextMessageViewDeviceTests.Stage(style: style)
    defer { stage.close(); AudioPlaybackCenter.shared.close() }
    let width = stage.window.bounds.width
    stage.root.backgroundColor = style == .dark ? .black : .white
    let messages = [
      Self.voice(7_201, seconds: 12, outgoing: false), Self.voice(7_202, seconds: 12, outgoing: true),
      Self.voice(7_203, seconds: 3, outgoing: false), Self.voice(7_204, seconds: 105, outgoing: true),
      Self.voice(7_205, seconds: 48, caption: "Voice note with a caption that is wider than the memo above it", outgoing: false),
    ]
    var rows: [UIImage] = []
    for (index, message) in messages.enumerated() {
      if index < 2 { try await Self.load(message) } else { AudioPlaybackCenter.shared.close() }
      let (view, layout) = stage.render(message, width: width, category: .large)
      view.frame = CGRect(x: 0, y: 60, width: width, height: layout.size.height)
      view.layoutIfNeeded()
      try await Task.sleep(for: .milliseconds(200))
      let voice = try #require(Self.voiceView(in: view))
      #expect(voice.bounds.height == VoiceMessageView.rowHeight)
      #expect(view.bounds.contains(voice.convert(voice.bounds, to: view)))
      rows.append(UIGraphicsImageRenderer(bounds: view.bounds).image { _ in
        view.drawHierarchy(in: view.bounds, afterScreenUpdates: true)
      })
      view.removeFromSuperview()
    }
    let height = rows.reduce(16) { $0 + $1.size.height + 8 }
    let sheet = UIGraphicsImageRenderer(size: CGSize(width: width, height: height)).image { context in
      (style == .dark ? UIColor.black : UIColor.white).setFill()
      context.fill(CGRect(x: 0, y: 0, width: width, height: height))
      var y: CGFloat = 8
      for row in rows { row.draw(at: CGPoint(x: 0, y: y)); y += row.size.height + 8 }
    }
    let name = style == .dark ? "dark" : "light"
    let data = try #require(sheet.pngData())
    Attachment.record(Array(data), named: "voice-rows-\(name).png")
    if let directory = ProcessInfo.processInfo.environment["VOICE_ROWS_SNAPSHOT_DIR"] {
      try data.write(to: URL(fileURLWithPath: directory).appendingPathComponent("ios-voice-rows-\(name).png"))
    }
  }
}
