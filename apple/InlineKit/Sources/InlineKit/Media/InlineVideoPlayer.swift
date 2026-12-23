import AVFoundation
import Foundation

/// Plays a video silently inside a chat message. The view adds `layer` over the thumbnail and
/// shows it once `onFirstFrame` fires, so the picture never flashes empty.
///
/// It never touches the sound of other apps: its audio tracks are off before it plays, and on
/// iOS 27 it is disconnected from the audio session altogether.
@MainActor
public final class InlineVideoPlayer {
  public let layer = AVPlayerLayer()
  public var onFirstFrame: (() -> Void)? {
    didSet { if hasFirstFrame { onFirstFrame?() } }
  }
  /// Called about once a second with the seconds left, for the duration badge.
  public var onRemainingTime: ((Double) -> Void)?
  public private(set) var hasFirstFrame = false

  var onEnd: (() -> Void)?
  var onFailure: (() -> Void)?

  private let player: AVPlayer
  private let source: InlineVideoSource
  private let startTime: Double
  private let loops: Bool
  private var isStopped = false
  private var hasStarted = false
  private var observations: [NSKeyValueObservation] = []
  private var endObserver: NSObjectProtocol?
  private var timeObserver: Any?

  init(source: InlineVideoSource, startTime: Double, loops: Bool) {
    self.source = source
    self.startTime = startTime
    self.loops = loops
    let item = AVPlayerItem(asset: source.stream?.asset ?? AVURLAsset(url: source.url))
    player = AVPlayer(playerItem: item)
    player.isMuted = true
    player.actionAtItemEnd = .pause
    player.preventsDisplaySleepDuringVideoPlayback = false
    player.allowsExternalPlayback = false
    #if os(iOS)
    player.audiovisualBackgroundPlaybackPolicy = .pauses
    if #available(iOS 27.0, *) { player.setDisconnectedFromSystemAudio(true) }
    #endif
    layer.videoGravity = .resizeAspectFill
    layer.player = player
    observe(item)
  }

  /// Loops a silent video that is on this device.
  public convenience init(looping file: URL) {
    self.init(source: InlineVideoSource(url: file), startTime: 0, loops: true)
  }

  public var currentTime: Double {
    guard hasStarted else { return startTime }
    let seconds = player.currentTime().seconds
    return seconds.isFinite ? seconds : startTime
  }

  public var duration: Double {
    let seconds = player.currentItem?.duration.seconds ?? 0
    return seconds.isFinite ? seconds : 0
  }

  func stop() {
    guard !isStopped else { return }
    isStopped = true
    observations.forEach { $0.invalidate() }
    observations.removeAll()
    if let endObserver { NotificationCenter.default.removeObserver(endObserver) }
    if let timeObserver { player.removeTimeObserver(timeObserver) }
    player.pause()
    layer.player = nil
    layer.removeFromSuperlayer()
    player.replaceCurrentItem(with: nil)
    source.stream?.close()
  }

  isolated deinit {
    stop()
  }

  private func observe(_ item: AVPlayerItem) {
    observations.append(item.observe(\.status, options: [.initial, .new]) { [weak self] _, _ in
      Task { @MainActor [weak self] in self?.statusChanged() }
    })
    observations.append(layer.observe(\.isReadyForDisplay, options: [.new]) { [weak self] _, change in
      guard change.newValue == true else { return }
      Task { @MainActor [weak self] in self?.showFirstFrame() }
    })
    endObserver = NotificationCenter.default.addObserver(
      forName: AVPlayerItem.didPlayToEndTimeNotification, object: item, queue: .main
    ) { [weak self] _ in
      MainActor.assumeIsolated {
        guard let self, !self.isStopped else { return }
        if self.loops {
          self.player.seek(to: .zero)
          self.player.playImmediately(atRate: 1)
        } else {
          self.onEnd?()
        }
      }
    }
    timeObserver = player.addPeriodicTimeObserver(
      forInterval: CMTime(seconds: 1, preferredTimescale: 600), queue: .main
    ) { [weak self] _ in
      MainActor.assumeIsolated {
        guard let self, self.duration > 0 else { return }
        self.onRemainingTime?(max(0, self.duration - self.currentTime))
      }
    }
  }

  private func statusChanged() {
    guard !isStopped, let item = player.currentItem else { return }
    if item.status == .failed {
      onFailure?()
      return
    }
    guard item.status == .readyToPlay, !hasStarted else { return }
    for track in item.tracks where track.assetTrack?.mediaType == .audio { track.isEnabled = false }
    guard startTime > 0, startTime < duration else {
      start()
      return
    }
    player.seek(
      to: CMTime(seconds: startTime, preferredTimescale: 600), toleranceBefore: .zero, toleranceAfter: .zero
    ) { [weak self] _ in
      Task { @MainActor [weak self] in
        guard let self, !self.isStopped, !self.hasStarted else { return }
        self.start()
      }
    }
  }

  private func start() {
    hasStarted = true
    player.playImmediately(atRate: 1)
    showFirstFrame()
  }

  /// A video that continues draws its beginning before it reaches its start time.
  private func showFirstFrame() {
    guard !isStopped, !hasFirstFrame, hasStarted, layer.isReadyForDisplay else { return }
    hasFirstFrame = true
    onFirstFrame?()
  }
}

/// Where a chat video's bytes come from.
public struct InlineVideoSource {
  public let url: URL
  /// Set when the video plays while it downloads; `url` is then unused.
  public let stream: NativeVideoStream?

  init(url: URL, stream: NativeVideoStream? = nil) {
    self.url = url
    self.stream = stream
  }
}
