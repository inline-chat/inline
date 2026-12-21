import AVFoundation
import Foundation

/// Plays audio that may still be downloading, backed by `AVPlayer`.
@MainActor
public final class AVPlayerPlaybackEngine: AudioStreamPlaybackEngine {
  public var onFinish: ((TimeInterval) -> Void)?
  public var onFailure: (() -> Void)?
  public var onUpdate: (() -> Void)?

  private var player: AVPlayer?
  private var stream: AudioPlaybackStream?
  private var wantsPlay = false
  /// The newest seek, until it is done. It replaces an older one right away: that one may be
  /// waiting for a part that is still far from downloaded.
  private var seek: Seek?
  private var observations: [NSKeyValueObservation] = []
  private var notificationTokens: [any NSObjectProtocol] = []
  /// Callbacks hop to the main actor, so one can arrive for audio that was already replaced.
  private var generation = 0

  private struct Seek {
    let id = UUID()
    let target: TimeInterval
    var isRunning = false
  }

  public init() {}

  /// Where playback is, or is going while a seek is under way.
  public var currentTime: TimeInterval {
    get {
      if let seek { return seek.target }
      let seconds = player?.currentTime().seconds ?? 0
      return seconds.isFinite ? seconds : 0
    }
    set {
      guard player != nil, newValue.isFinite else { return }
      seek = Seek(target: max(0, newValue))
      runSeek()
    }
  }

  public var duration: TimeInterval {
    let seconds = player?.currentItem?.duration.seconds ?? 0
    return seconds.isFinite ? max(0, seconds) : 0
  }

  public var isPlaying: Bool { wantsPlay }

  public var isAudible: Bool { wantsPlay && player?.timeControlStatus == .playing }

  public var isBuffering: Bool {
    guard wantsPlay, let player, let item = player.currentItem, item.status != .failed else { return false }
    guard item.status == .readyToPlay else { return true }
    return switch player.timeControlStatus {
      case .paused: seek != nil
      // A brief check the player makes before it knows whether it has to wait.
      case .waitingToPlayAtSpecifiedRate: player.reasonForWaitingToPlay != .evaluatingBufferingRate
      default: false
    }
  }

  public var playbackRate: Float = 1 {
    didSet {
      guard let player else { return }
      player.defaultRate = playbackRate
      if player.timeControlStatus != .paused { player.rate = playbackRate }
    }
  }

  public var volume: Float = 1 {
    didSet { player?.volume = volume }
  }

  public func load(contentsOf fileURL: URL) throws {
    load(AudioPlaybackStream(asset: AVURLAsset(url: fileURL)))
  }

  public func load(_ stream: AudioPlaybackStream) {
    stop()
    let item = AVPlayerItem(asset: stream.asset)
    item.audioTimePitchAlgorithm = .timeDomain
    let player = AVPlayer(playerItem: item)
    player.actionAtItemEnd = .pause
    player.allowsExternalPlayback = false
    player.defaultRate = playbackRate
    player.volume = volume
    self.stream = stream
    self.player = player
    observe(player, item)
  }

  public func prepare() throws {
    guard let item = player?.currentItem, item.status != .failed else { throw AudioPlaybackError.preparationFailed }
  }

  public func play() -> Bool {
    guard let item = player?.currentItem, item.status != .failed else { return false }
    wantsPlay = true
    startIfReady()
    return true
  }

  public func pause() {
    wantsPlay = false
    player?.pause()
  }

  public func stop() {
    generation += 1
    observations.forEach { $0.invalidate() }
    observations.removeAll()
    notificationTokens.forEach { NotificationCenter.default.removeObserver($0) }
    notificationTokens.removeAll()
    wantsPlay = false
    seek = nil
    player?.pause()
    player?.replaceCurrentItem(with: nil)
    player = nil
    stream?.close()
    stream = nil
  }

  isolated deinit {
    stop()
  }

  /// Starts only after a start position was reached, so audio that continues never plays a blip
  /// of its beginning. AVPlayer's own wait for a comfortable buffer misjudges bytes served by a
  /// resource loader, so playback begins as soon as there is anything to play; leaving that wait
  /// on still lets it recover from a stall by itself.
  private func startIfReady() {
    guard wantsPlay, seek == nil, let player, player.timeControlStatus == .paused else { return }
    player.playImmediately(atRate: player.defaultRate)
  }

  private func runSeek() {
    guard let seek, !seek.isRunning, let player, player.currentItem?.status == .readyToPlay else { return }
    self.seek?.isRunning = true
    player.seek(
      to: CMTime(seconds: seek.target, preferredTimescale: 600), toleranceBefore: .zero, toleranceAfter: .zero
    ) { [weak self] _ in
      Task { @MainActor [weak self] in
        guard let self, self.seek?.id == seek.id else { return }
        self.seek = nil
        startIfReady()
        onUpdate?()
      }
    }
  }

  private func playerChanged() {
    guard let player, let item = player.currentItem else { return }
    if item.status == .failed || player.status == .failed {
      onFailure?()
      return
    }
    runSeek()
    onUpdate?()
  }

  private func observe(_ player: AVPlayer, _ item: AVPlayerItem) {
    let generation = generation
    let changed: @Sendable () -> Void = { [weak self] in
      Task { @MainActor [weak self] in
        guard let self, self.generation == generation else { return }
        playerChanged()
      }
    }
    observations = [
      player.observe(\.timeControlStatus) { _, _ in changed() },
      player.observe(\.reasonForWaitingToPlay) { _, _ in changed() },
      item.observe(\.status) { _, _ in changed() },
      item.observe(\.duration) { _, _ in changed() },
    ]
    notificationTokens = [
      NotificationCenter.default.addObserver(
        forName: AVPlayerItem.didPlayToEndTimeNotification, object: item, queue: .main
      ) { [weak self] _ in
        MainActor.assumeIsolated {
          // A seek asked for at the very end wins over the end.
          guard let self, self.generation == generation, self.seek == nil else { return }
          self.wantsPlay = false
          self.onFinish?(self.duration)
        }
      },
      NotificationCenter.default.addObserver(
        forName: AVPlayerItem.failedToPlayToEndTimeNotification, object: item, queue: .main
      ) { [weak self] _ in
        MainActor.assumeIsolated {
          guard let self, self.generation == generation else { return }
          self.onFailure?()
        }
      },
    ]
  }
}
