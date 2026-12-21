import Foundation
import InlineKit
import QuartzCore
import Testing
#if os(macOS)
import AppKit
import InlineProtocol
#endif

@testable import InlineUI

@Suite("Voice message waveform")
struct VoiceWaveformBarsTests {
  @Test("a memo whose levels all sit near the top still shows its rhythm")
  func loudLevelsKeepContrast() {
    let levels = Data((0 ..< 96).map { $0.isMultiple(of: 8) ? 250 : 190 })
    let bars = VoiceWaveformBars.heights(levels: levels, count: 96)
    #expect(bars.max() == 1)
    #expect((bars.min() ?? 1) < 0.2)
  }

  @Test("steady noise stays even instead of being stretched into speech")
  func steadyLevelsStayEven() {
    let levels = Data((0 ..< 96).map { UInt8(120 + $0 % 3) })
    let bars = VoiceWaveformBars.heights(levels: levels, count: 48)
    #expect((bars.max() ?? 0) - (bars.min() ?? 0) < 0.05)
  }

  @Test("silence is low, and no levels draw the shortest bars", arguments: [Data(repeating: 4, count: 96), Data()])
  func silence(levels: Data) {
    let bars = VoiceWaveformBars.heights(levels: levels, count: 40)
    #expect(bars.count == 40)
    #expect((bars.max() ?? 1) < 0.15)
  }

  @Test("any number of levels fits any number of bars", arguments: [1, 2, 12, 48, 96, 500], [1, 2, 44, 96, 130])
  func counts(levels: Int, bars: Int) {
    let heights = VoiceWaveformBars.heights(levels: Data((0 ..< levels).map { UInt8($0 % 256) }), count: bars)
    #expect(heights.count == bars)
    #expect(heights.allSatisfy { $0 >= 0 && $0 <= 1 })
  }
}

@MainActor
@Suite("Voice message playback position")
struct VoiceWaveformLayerTests {
  private func waveform() -> (VoiceWaveformLayer, CALayer) {
    let waveform = VoiceWaveformLayer(metrics: .init(barWidth: 2, barSpacing: 2, minimumBarHeight: 2, alignment: .bottom))
    waveform.setLevels(Data((0 ..< 96).map { UInt8($0 * 2) }))
    waveform.layout(in: CGRect(x: 0, y: 0, width: 200, height: 16), scale: 2)
    let clip = waveform.layer.sublayers![1]
    return (waveform, clip)
  }

  private func run(_ clip: CALayer) -> CABasicAnimation? {
    clip.animation(forKey: "playback") as? CABasicAnimation
  }

  @Test("playing runs to the end once; ticks that agree with it change nothing")
  func ticksReuseTheRun() throws {
    let (waveform, clip) = waveform()
    waveform.setProgress(0.2, remaining: 80, now: 1000)
    let first = try #require(run(clip))
    #expect(first.duration == 80)
    for tick in 1 ... 20 {
      let elapsed = Double(tick) * 0.1
      waveform.setProgress(0.2 + elapsed / 100, remaining: 80 - elapsed, now: 1000 + elapsed)
    }
    #expect(run(clip) === first)
  }

  @Test("a late tick eases back without moving the edge; a seek jumps")
  func driftAndSeek() throws {
    let (waveform, clip) = waveform()
    waveform.setProgress(0.2, remaining: 80, now: 1000)
    // Drawn at 0.22 by now; the player says 0.217, 0.3 seconds behind.
    waveform.setProgress(0.217, remaining: 78.3, now: 1002)
    let eased = try #require(run(clip)?.fromValue as? CGFloat)
    #expect(abs(eased - waveform.contentWidth * 0.22) < 0.01)
    waveform.setProgress(0.7, remaining: 30, now: 1002.1)
    let jumped = try #require(run(clip)?.fromValue as? CGFloat)
    #expect(abs(jumped - waveform.contentWidth * 0.7) < 0.01)
  }

  @Test("a new speed restarts the run, and pausing holds the edge still")
  func speedAndPause() throws {
    let (waveform, clip) = waveform()
    waveform.setProgress(0.5, remaining: 50, now: 1000)
    waveform.setProgress(0.5, remaining: 25, now: 1000)
    #expect(run(clip)?.duration == 25)
    waveform.setProgress(0.5)
    #expect(run(clip) == nil)
    #expect(abs(clip.bounds.width - waveform.contentWidth * 0.5) < 0.01)
  }

  @Test("with no room for bars a reused waveform draws none, not the last memo's")
  func noRoom() throws {
    let (waveform, clip) = waveform()
    waveform.setProgress(0.5)
    waveform.layout(in: CGRect(x: 0, y: 0, width: 0, height: 16), scale: 2)
    let shapes = try [#require(waveform.layer.sublayers?.first), #require(clip.sublayers?.first)]
    #expect(shapes.allSatisfy { ($0 as? CAShapeLayer)?.path == nil })
    #expect(waveform.contentWidth == 0)
    #expect(clip.bounds.width == 0)
  }
}

@MainActor
@Suite("Voice message button")
struct VoiceMessageGlyphTests {
  @Test("play and pause share their structure, so one can turn into the other")
  func morphs() {
    func elements(_ symbol: VoiceMessageGlyphLayer.Symbol) -> [CGPathElementType] {
      var types: [CGPathElementType] = []
      VoiceMessageGlyphLayer.filledPath(symbol).applyWithBlock { types.append($0.pointee.type) }
      return types
    }
    #expect(!elements(.play).isEmpty)
    #expect(elements(.play) == elements(.pause))
  }

  @Test("a reused button shows its own symbol at once, not the end of the last message's morph")
  func reuseDropsTheMorph() {
    let glyph = VoiceMessageGlyphLayer()
    glyph.setSymbol(.play, animated: false)
    glyph.setSymbol(.pause, animated: true)
    let shapes = glyph.layer.sublayers ?? []
    #expect(shapes.contains { $0.animation(forKey: "morph") != nil })
    glyph.setSymbol(.download, animated: false)
    #expect(shapes.allSatisfy { $0.animation(forKey: "morph") == nil && $0.animation(forKey: "swap") == nil })
  }

  @Test("the time follows what the message is doing")
  func time() {
    var state = VoiceMessageModel.State()
    state.duration = 105
    #expect(VoiceMessageView.timeText(for: state, scrubProgress: nil) == "1:45")
    state.isCurrent = true
    state.currentTime = 44.4
    #expect(VoiceMessageView.timeText(for: state, scrubProgress: nil) == "0:44")
    #expect(VoiceMessageView.timeText(for: state, scrubProgress: 0.5) == "0:53")
    state.isCurrent = false
    state.action = .cancelDownload
    state.downloadProgress = 0.62
    #expect(VoiceMessageView.timeText(for: state, scrubProgress: nil) == "62%")
    state.downloadProgress = 0.999
    #expect(VoiceMessageView.timeText(for: state, scrubProgress: nil) == "99%")
    state.action = .retryDownload
    state.downloadProgress = nil
    #expect(VoiceMessageView.timeText(for: state, scrubProgress: nil) == "Failed")
  }
}

#if os(macOS)
@MainActor
@Suite("Voice message view on macOS")
struct VoiceMessageViewMacTests {
  /// A memo with no file and no server id, so nothing downloads or plays.
  private static func memo(_ id: Int64) -> InlineKit.Message {
    var voice = Client_MessageVoiceContent()
    voice.duration = 12
    voice.waveform = Data((0 ..< 48).map { UInt8($0 * 5) })
    var payload = Client_MessageContentPayload()
    payload.voice = voice
    var message = InlineKit.Message(
      messageId: id, fromId: 1, date: Date(timeIntervalSince1970: 0), text: nil,
      peerUserId: 2, peerThreadId: nil, chatId: 3, contentPayload: payload
    )
    // A message read from the database has its own row id; the view tells messages apart by it.
    message.globalId = id
    return message
  }

  private static func window(showing view: VoiceMessageView) -> NSWindow {
    let window = NSWindow(
      contentRect: NSRect(x: 0, y: 0, width: 240, height: 40), styleMask: [.borderless], backing: .buffered, defer: true
    )
    window.isReleasedWhenClosed = false
    view.frame = NSRect(x: 0, y: 0, width: 200, height: VoiceMessageView.rowHeight)
    window.contentView?.addSubview(view)
    view.layoutSubtreeIfNeeded()
    return window
  }

  private static func mouseDown(on view: VoiceMessageView, x: CGFloat) throws {
    let event = try #require(NSEvent.mouseEvent(
      with: .leftMouseDown, location: view.convert(NSPoint(x: x, y: view.bounds.midY), to: nil),
      modifierFlags: [], timestamp: 0, windowNumber: view.window?.windowNumber ?? 0, context: nil,
      eventNumber: 0, clickCount: 1, pressure: 1
    ))
    view.mouseDown(with: event)
  }

  /// The button dims while pressed.
  private static func isPressed(_ view: VoiceMessageView) -> Bool {
    view.layer?.sublayers?.first?.opacity == 0.5
  }

  @Test("a press on the button that the row's reload cuts off is gone when the row comes back")
  func pressEndsOffWindow() throws {
    let view = VoiceMessageView()
    view.configure(message: Self.memo(1), outgoing: false)
    let window = Self.window(showing: view)
    try Self.mouseDown(on: view, x: 8)
    #expect(Self.isPressed(view))
    view.removeFromSuperview()
    window.contentView?.addSubview(view)
    #expect(!Self.isPressed(view))
  }

  @Test("a press carries over to no other message")
  func pressEndsWithItsMessage() throws {
    let view = VoiceMessageView()
    view.configure(message: Self.memo(1), outgoing: false)
    let window = Self.window(showing: view)
    try Self.mouseDown(on: view, x: 8)
    view.configure(message: Self.memo(2), outgoing: false)
    #expect(!Self.isPressed(view))
    _ = window
  }

  @Test("a click on the waveform of a memo that can't seek doesn't press the button")
  func waveformIsNotTheButton() throws {
    let view = VoiceMessageView()
    view.configure(message: Self.memo(1), outgoing: false)
    let window = Self.window(showing: view)
    try Self.mouseDown(on: view, x: 100)
    #expect(!Self.isPressed(view))
    #expect(view.acceptsFirstMouse(for: nil))
    _ = window
  }

  @Test("a view taken out of its window is freed, with its tooltip and player subscription")
  func freed() {
    weak var released: VoiceMessageView?
    var window: NSWindow?
    autoreleasepool {
      let view = VoiceMessageView()
      view.configure(message: Self.memo(1), outgoing: false)
      window = Self.window(showing: view)
      released = view
      view.removeFromSuperview()
    }
    #expect(released == nil)
    #expect(window != nil)
  }
}
#endif
