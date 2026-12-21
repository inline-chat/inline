import AVFoundation
import Foundation

/// Minimal engine boundary around concrete audio playback.
///
/// The center owns state transitions; engines only load audio and expose player timing. This
/// keeps the observable layer testable and lets local files and downloading audio share it.
@MainActor
public protocol AudioPlaybackEngine: AnyObject {
  var currentTime: TimeInterval { get set }
  /// 0 while it is unknown, such as before streamed audio has loaded.
  var duration: TimeInterval { get }
  var isPlaying: Bool { get }
  /// Playing and making sound: a stream that is still waiting for data is not yet audible.
  var isAudible: Bool { get }
  /// Playback was asked for and is waiting on data.
  var isBuffering: Bool { get }
  var playbackRate: Float { get set }
  var volume: Float { get set }
  var onFinish: ((TimeInterval) -> Void)? { get set }
  var onFailure: (() -> Void)? { get set }

  func load(contentsOf fileURL: URL) throws
  func prepare() throws
  func play() -> Bool
  func pause()
  func stop()
}

public extension AudioPlaybackEngine {
  var isBuffering: Bool { false }
  var isAudible: Bool { isPlaying }
}

/// An engine for audio that may still be downloading. Its duration and readiness arrive later.
@MainActor
public protocol AudioStreamPlaybackEngine: AudioPlaybackEngine {
  /// Called when the duration or the buffering state may have changed.
  var onUpdate: (() -> Void)? { get set }

  func load(_ stream: AudioPlaybackStream)
}

/// Audio served to the player while it downloads. AVFoundation holds an asset's loader weakly,
/// so `onClose` is what keeps the loader alive until playback ends.
@MainActor
public final class AudioPlaybackStream {
  public let asset: AVURLAsset
  private var onClose: (() -> Void)?

  public init(asset: AVURLAsset, onClose: (() -> Void)? = nil) {
    self.asset = asset
    self.onClose = onClose
  }

  public func close() {
    let onClose = onClose
    self.onClose = nil
    onClose?()
  }
}
