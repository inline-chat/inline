import Foundation

/// Observable value state for global audio playback.
///
/// Keep this as lightweight data. Playback ownership and AVFoundation details
/// live in `AudioPlaybackCenter` and `AudioPlaybackEngine`.
public struct AudioPlaybackState: Equatable, Sendable {
  public var item: AudioPlaybackItem?
  public var sourceURL: URL?
  public var display: AudioPlaybackDisplay?
  public var openTarget: AudioPlaybackOpenTarget?
  public var isPlaying: Bool
  public var currentTime: TimeInterval
  /// 0 until it is known.
  public var duration: TimeInterval
  public var playbackRate: Float
  public var volume: Float
  /// Playing, but waiting for more of the audio to arrive.
  public var isBuffering: Bool
  /// Plays while it downloads, so there is no `sourceURL`.
  public var isStreaming: Bool

  public init(
    item: AudioPlaybackItem? = nil,
    sourceURL: URL? = nil,
    display: AudioPlaybackDisplay? = nil,
    openTarget: AudioPlaybackOpenTarget? = nil,
    isPlaying: Bool = false,
    currentTime: TimeInterval = 0,
    duration: TimeInterval = 0,
    playbackRate: Float = 1,
    volume: Float = 1,
    isBuffering: Bool = false,
    isStreaming: Bool = false
  ) {
    self.item = item
    self.sourceURL = sourceURL
    self.display = display
    self.openTarget = openTarget
    self.isPlaying = isPlaying
    self.currentTime = currentTime
    self.duration = duration
    self.playbackRate = playbackRate
    self.volume = volume
    self.isBuffering = isBuffering
    self.isStreaming = isStreaming
  }
}

/// Playback times as controls show them.
public enum AudioPlaybackTime {
  /// `m:ss`, or `h:mm:ss` from an hour on.
  public static func label(_ seconds: TimeInterval) -> String {
    let total = Int(max(seconds.isFinite ? seconds : 0, 0))
    let (hours, minutes, rest) = (total / 3_600, total / 60 % 60, total % 60)
    return hours > 0
      ? String(format: "%d:%02d:%02d", hours, minutes, rest)
      : String(format: "%d:%02d", minutes, rest)
  }

  /// `elapsed / duration`, or only the elapsed time while the duration is unknown.
  public static func progressLabel(_ time: TimeInterval, duration: TimeInterval) -> String {
    duration > 0 ? "\(label(time)) / \(label(duration))" : label(time)
  }
}
