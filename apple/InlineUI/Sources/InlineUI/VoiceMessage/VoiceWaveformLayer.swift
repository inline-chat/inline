import Foundation
import QuartzCore

/// Turns a voice message's stored levels into bar heights.
enum VoiceWaveformBars {
  /// Levels closer together than this share of full scale are drawn as nearly even, so steady
  /// noise doesn't look like speech.
  private static let minimumSpread: CGFloat = 0.2
  /// Below this peak the recording is close to silence and its bars stay low.
  private static let quietPeak: CGFloat = 0.15

  /// `count` heights from 0 to 1. Recorders store the loudest level of each moment, so a long memo's
  /// levels all sit near the top; the range the memo really uses is stretched to show its rhythm.
  static func heights(levels: Data, count: Int) -> [CGFloat] {
    guard count > 0 else { return [] }
    guard !levels.isEmpty else { return Array(repeating: 0, count: count) }

    let resampled = resample(levels.map { CGFloat($0) / 255 }, count: count)
    let sorted = resampled.sorted()
    let peak = sorted[sorted.count - 1]
    guard peak > 0 else { return Array(repeating: 0, count: count) }

    // The tenth percentile, so one pause doesn't flatten the rest.
    let quiet = sorted[(sorted.count - 1) / 10]
    let floor = max(0, min(quiet, peak - minimumSpread))
    let loudness = min(1, peak / quietPeak)
    return resampled.map { level in
      let value = max(0, level - floor) / (peak - floor)
      return (0.12 + 0.88 * value) * loudness
    }
  }

  private static func resample(_ levels: [CGFloat], count: Int) -> [CGFloat] {
    if levels.count == count { return levels }
    if levels.count < count {
      guard levels.count > 1, count > 1 else { return Array(repeating: levels[0], count: count) }
      let step = CGFloat(levels.count - 1) / CGFloat(count - 1)
      return (0 ..< count).map { index in
        let position = CGFloat(index) * step
        let lower = min(Int(position), levels.count - 2)
        let fraction = position - CGFloat(lower)
        return levels[lower] * (1 - fraction) + levels[lower + 1] * fraction
      }
    }
    let size = Double(levels.count) / Double(count)
    return (0 ..< count).map { index in
      let start = Int(Double(index) * size)
      let end = min(levels.count, max(start + 1, Int(Double(index + 1) * size)))
      let bucket = levels[start ..< end]
      return bucket.reduce(0, +) / CGFloat(bucket.count)
    }
  }
}

/// A waveform drawn once as two sets of bars, the played ones clipped to the playback position.
///
/// While audio plays, Core Animation moves the clip's edge to the end of the memo by itself, so
/// playback costs no drawing or layout. Coordinates are top-left, as in UIKit and flipped AppKit views.
@MainActor
final class VoiceWaveformLayer {
  enum Alignment {
    case center
    case bottom
  }

  struct Metrics: Equatable {
    var barWidth: CGFloat
    var barSpacing: CGFloat
    var minimumBarHeight: CGFloat
    var alignment: Alignment
  }

  let layer = CALayer()
  private let unplayed = CAShapeLayer()
  private let clip = CALayer()
  private let played = CAShapeLayer()

  private let metrics: Metrics
  private var levels = Data()
  private var size = CGSize.zero
  private var scale: CGFloat = 0

  /// Width the bars really take, which a whole number of bars rarely fills exactly.
  private(set) var contentWidth: CGFloat = 0

  private struct Playback {
    var startProgress: CGFloat
    var startTime: CFTimeInterval
    var remaining: TimeInterval
  }

  private var playback: Playback?
  private var progress: CGFloat = 0

  private static let playbackKey = "playback"
  /// How far the drawn edge may be from the player, in seconds, before it is corrected.
  private static let tolerance: TimeInterval = 0.12
  /// A larger difference is a seek, which jumps; a smaller one is absorbed by the remaining run.
  private static let seekThreshold: TimeInterval = 0.6

  init(metrics: Metrics) {
    self.metrics = metrics
    clip.anchorPoint = .zero
    clip.masksToBounds = true
    clip.addSublayer(played)
    layer.addSublayer(unplayed)
    layer.addSublayer(clip)
    for shape in [unplayed, played] {
      shape.anchorPoint = .zero
      shape.strokeColor = nil
    }
  }

  func setColors(played: CGColor, unplayed: CGColor) {
    withoutLayerActions {
      self.played.fillColor = played
      self.unplayed.fillColor = unplayed
    }
  }

  func setLevels(_ levels: Data) {
    guard levels != self.levels else { return }
    self.levels = levels
    redraw()
  }

  func layout(in frame: CGRect, scale: CGFloat) {
    withoutLayerActions { layer.frame = frame }
    guard frame.size != size || scale != self.scale else { return }
    size = frame.size
    self.scale = scale
    redraw()
  }

  /// Shows `progress`. With `remaining`, the real seconds left at the current speed, the edge keeps
  /// moving until the end; without it the edge holds still.
  func setProgress(_ progress: CGFloat, remaining: TimeInterval? = nil, now: CFTimeInterval = CACurrentMediaTime()) {
    let progress = min(max(progress, 0), 1)
    guard let remaining, remaining > 0.01, progress < 1 else {
      guard playback != nil || progress != self.progress else { return }
      playback = nil
      self.progress = progress
      clip.removeAnimation(forKey: Self.playbackKey)
      withoutLayerActions { clip.bounds.size.width = contentWidth * progress }
      return
    }

    var start = progress
    if let playback, clip.animation(forKey: Self.playbackKey) != nil {
      let drawn = drawnProgress(playback, now: now)
      let secondsPerUnit = remaining / Double(1 - progress)
      let drift = abs(Double(drawn - progress)) * secondsPerUnit
      let drawnRemaining = playback.remaining - (now - playback.startTime)
      if drift < Self.tolerance, abs(drawnRemaining - remaining) < Self.tolerance * 2 { return }
      if drift < Self.seekThreshold { start = drawn }
    }
    self.progress = progress
    playback = Playback(startProgress: start, startTime: now, remaining: remaining)
    animatePlayback(now: now)
  }

  /// Core Animation drops animations when a layer leaves its window; the next `setProgress` restarts them.
  func stopAnimating() {
    playback = nil
    clip.removeAnimation(forKey: Self.playbackKey)
  }

  private func drawnProgress(_ playback: Playback, now: CFTimeInterval) -> CGFloat {
    let elapsed = min(max((now - playback.startTime) / playback.remaining, 0), 1)
    return playback.startProgress + (1 - playback.startProgress) * CGFloat(elapsed)
  }

  private func animatePlayback(now: CFTimeInterval) {
    guard let playback else { return }
    let drawn = drawnProgress(playback, now: now)
    let animation = CABasicAnimation(keyPath: "bounds.size.width")
    animation.fromValue = contentWidth * drawn
    animation.toValue = contentWidth
    animation.duration = max(playback.remaining - (now - playback.startTime), 0.01)
    animation.timingFunction = CAMediaTimingFunction(name: .linear)
    // Holds at the end until the player says it finished.
    animation.fillMode = .forwards
    animation.isRemovedOnCompletion = false
    withoutLayerActions { clip.bounds.size.width = contentWidth * drawn }
    clip.add(animation, forKey: Self.playbackKey)
  }

  private func redraw() {
    guard scale > 0, size.width > 0, size.height > 0 else {
      // No room for bars: draw none, or a reused layer keeps the last memo's at their old width.
      contentWidth = 0
      withoutLayerActions {
        for shape in [unplayed, played] { shape.path = nil }
        clip.bounds.size.width = 0
      }
      return
    }
    // Whole pixels keep every bar equally sharp.
    let barWidth = max(1, (metrics.barWidth * scale).rounded()) / scale
    let pitch = barWidth + max(1, (metrics.barSpacing * scale).rounded()) / scale
    let spacing = pitch - barWidth
    let count = max(1, Int((size.width + spacing) / pitch))
    let path = CGMutablePath()
    for (index, height) in VoiceWaveformBars.heights(levels: levels, count: count).enumerated() {
      let barHeight = (max(metrics.minimumBarHeight, size.height * height) * scale).rounded() / scale
      let y = switch metrics.alignment {
      case .center: (size.height - barHeight) / 2
      case .bottom: size.height - barHeight
      }
      let radius = min(barWidth, barHeight) / 2
      path.addRoundedRect(
        in: CGRect(x: CGFloat(index) * pitch, y: y, width: barWidth, height: barHeight),
        cornerWidth: radius,
        cornerHeight: radius
      )
    }
    contentWidth = CGFloat(count) * pitch - spacing

    withoutLayerActions {
      for shape in [unplayed, played] {
        shape.contentsScale = scale
        shape.bounds = CGRect(origin: .zero, size: size)
        shape.position = .zero
        shape.path = path
      }
      clip.position = .zero
      clip.bounds = CGRect(x: 0, y: 0, width: contentWidth * progress, height: size.height)
    }
    if playback != nil { animatePlayback(now: CACurrentMediaTime()) }
  }
}

@MainActor
func withoutLayerActions(_ changes: () -> Void) {
  CATransaction.begin()
  CATransaction.setDisableActions(true)
  changes()
  CATransaction.commit()
}
