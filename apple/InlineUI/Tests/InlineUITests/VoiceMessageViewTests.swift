import Foundation
import InlineKit
import QuartzCore
import Testing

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
    state.action = .retryDownload
    state.downloadProgress = nil
    #expect(VoiceMessageView.timeText(for: state, scrubProgress: nil) == "Failed")
  }
}
