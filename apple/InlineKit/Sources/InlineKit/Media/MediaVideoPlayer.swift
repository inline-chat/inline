import AVFoundation
import Foundation
import InlineAudioPlayback
import Logger

/// Plays one video in a viewer: the iOS gallery and the macOS viewer share it.
///
/// On iOS a video with audio must hold `InlineAudioSession` before it plays, a muted or silent
/// video never takes it, and the session is released as soon as playback pauses, ends, or fails.
/// On macOS there is no session to hold; audible playback pauses Inline's other audio instead.
///
/// System controls (Picture in Picture, `AVPlayerView`, the lock screen) may drive `player`
/// directly, so the state here follows the player rather than only the calls made to this object.
@MainActor
public final class MediaVideoPlayer {
  public let player: AVPlayer
  public let url: URL
  /// Serves the player from the video's native download; nil when it plays `url` directly.
  public let stream: NativeVideoStream?
  /// Called when play state, time, or readiness changes.
  public var onUpdate: (() -> Void)?
  /// Called when the audio session refused this video's sound, such as during a call.
  public var onAudioDenied: ((any Error) -> Void)?
  /// Starts over at the end instead of pausing, for short clips.
  public var loops = false {
    // Pausing at the end would let go of the audio session between two rounds.
    didSet { player.actionAtItemEnd = loops ? .none : .pause }
  }

  /// Mute and speed carry from one video to the next for the rest of the app session.
  public static var prefersMuted = false
  public static var preferredRate: Float = 1
  public static let rates: [Float] = [0.5, 1, 1.25, 1.5, 2]
  /// Clips up to this long loop, in the chat and in a viewer.
  public static let loopingDuration: Double = 30

  public private(set) var isStopped = false
  private var hasAudio: Bool?
  private var wantsPlay = false
  private var observations: [NSKeyValueObservation] = []
  private var endObserver: NSObjectProtocol?
  private var timeObserver: Any?

  /// The seek the player is on, and the newest one asked for. Seeking again cancels the seek in
  /// flight, so a fast scrub would never show a frame; instead each finished seek goes on to the
  /// newest target. A seek into a part still downloading can take long, so a scrub waits for one
  /// only briefly, and an exact seek not at all.
  private var activeSeek: (seek: Seek, started: ContinuousClock.Instant)?
  private var nextSeek: Seek?
  private static let scrubSeekPatience: Duration = .milliseconds(300)
  /// Playback begins once the video has loaded and reached its start position, so a video that
  /// continues never flashes its beginning.
  private var startsAfterSeek = false

  private struct Seek {
    let id = UUID()
    let seconds: Double
    let exact: Bool
  }

  /// The duration from the message, used before the item has loaded its own.
  private let fallbackDuration: Double
  private let positionKey: MediaPlaybackKey?
  private let positions: MediaPlaybackPositionStore
  private var lastReport: Double?

  #if os(iOS)
  /// Holds on to the audio session while paused, for Picture in Picture: play may be pressed there
  /// while the app is in the background, where iOS can refuse a session.
  public var keepsSessionWhilePaused = false {
    didSet { if !keepsSessionWhilePaused { updateSession() } }
  }

  private var sessionToken: InlineAudioSession.Token?
  private var sessionIsStarting = false
  private var pauseForActivation = false
  #endif

  /// `position` continues the video where it was left and keeps that up to date. `startTime`
  /// wins over it, for a viewer taking over from a video playing in the chat. `hasAudio` is what
  /// the message says; only a true one is trusted, so a silent start can never skip the session.
  public convenience init(
    url: URL, stream: NativeVideoStream? = nil, fallbackDuration: Double = 0, hasAudio: Bool? = nil,
    position: MediaPlaybackKey? = nil, startTime: Double? = nil
  ) {
    self.init(
      url: url, stream: stream, fallbackDuration: fallbackDuration, hasAudio: hasAudio, position: position,
      startTime: startTime, positions: .shared
    )
  }

  init(
    url: URL, stream: NativeVideoStream?, fallbackDuration: Double, hasAudio: Bool?,
    position: MediaPlaybackKey?, startTime: Double?, positions: MediaPlaybackPositionStore
  ) {
    self.url = url
    self.stream = stream
    self.fallbackDuration = fallbackDuration
    self.hasAudio = hasAudio == true ? true : nil
    positionKey = position
    self.positions = positions
    let asset = stream?.asset ?? AVURLAsset(url: url)
    player = AVPlayer(playerItem: AVPlayerItem(asset: asset))
    player.actionAtItemEnd = .pause
    player.isMuted = Self.prefersMuted
    player.defaultRate = Self.preferredRate
    player.preventsDisplaySleepDuringVideoPlayback = true
    // Another device cannot read bytes served inside this app.
    player.allowsExternalPlayback = stream == nil
    observe()
    if let start = startTime ?? position.flatMap({ positions.position(for: $0)?.time }), start > 0 {
      nextSeek = Seek(seconds: start, exact: true)
    }
    if self.hasAudio == nil { inspectAudio(of: asset) }
  }

  private func inspectAudio(of asset: AVURLAsset) {
    Task { @MainActor [weak self] in
      let hasAudio: Bool
      do {
        hasAudio = try await !asset.loadTracks(withMediaType: .audio).isEmpty
      } catch {
        Log.shared.warning("Failed to inspect video audio tracks: \(error.localizedDescription)")
        // Unknown metadata must reserve audio before allowing playback.
        hasAudio = true
      }
      guard let self, !self.isStopped else { return }
      self.hasAudio = hasAudio
      if self.wantsPlay {
        self.play()
      }
    }
  }

  // MARK: - State

  /// Playing, or about to: the player itself stays paused while the audio session activates.
  public var isPlaying: Bool {
    wantsPlay || startsAfterSeek || isStartingSession || player.timeControlStatus != .paused
  }

  /// Waiting on data (or on track inspection) while playback was asked for.
  public var isBuffering: Bool {
    guard !isFailed else { return false }
    if wantsPlay || startsAfterSeek { return true }
    return player.timeControlStatus == .waitingToPlayAtSpecifiedRate
      && player.reasonForWaitingToPlay != .noItemToPlay
      && !isStartingSession
  }

  public var isFailed: Bool {
    player.status == .failed || player.currentItem?.status == .failed
  }

  /// Paused on the last frame after playing through.
  public var isAtEnd: Bool {
    !isPlaying && hasReachedEnd
  }

  private var hasReachedEnd: Bool {
    duration > 0 && currentTime >= duration - 0.1
  }

  /// A seek was asked for and the picture is not there yet.
  public var isSeekPending: Bool { nextSeek != nil }

  public var isMuted: Bool {
    get { player.isMuted }
    set {
      player.isMuted = newValue
      Self.prefersMuted = newValue
      onUpdate?()
    }
  }

  public var rate: Float {
    get { player.defaultRate }
    set {
      Self.preferredRate = newValue
      player.defaultRate = newValue
      if player.timeControlStatus != .paused {
        player.rate = newValue
      }
      onUpdate?()
    }
  }

  /// Where the video is, or is going while a seek is under way.
  public var currentTime: Double {
    if let nextSeek { return nextSeek.seconds }
    let seconds = player.currentTime().seconds
    return seconds.isFinite ? seconds : 0
  }

  public var duration: Double {
    let seconds = player.currentItem?.duration.seconds ?? 0
    return seconds.isFinite ? seconds : 0
  }

  private var knownDuration: Double {
    duration > 0 ? duration : fallbackDuration
  }

  // MARK: - Commands

  /// Plays, starting over when the video is at its end.
  public func play() {
    guard !isStopped else { return }
    // By where it is going: a seek to the end may still be under way.
    if hasReachedEnd, player.timeControlStatus == .paused { seek(toSeconds: 0) }
    wantsPlay = true
    guard hasAudio != nil else {
      onUpdate?()
      return
    }
    wantsPlay = false
    if acquireSession() {
      start()
    }
    onUpdate?()
  }

  /// Plays as soon as there is anything to show. AVPlayer's own wait for a comfortable buffer
  /// misjudges bytes served by a resource loader and adds about half a second; leaving that wait
  /// on still lets it recover from a stall by itself.
  private func start() {
    if nextSeek != nil, player.timeControlStatus == .paused {
      startsAfterSeek = true
      return
    }
    startsAfterSeek = false
    player.playImmediately(atRate: player.defaultRate)
  }

  public func pause() {
    wantsPlay = false
    startsAfterSeek = false
    // Otherwise the session would start playback once it is active.
    if isStartingSession { releaseSession() }
    player.pause()
    reportPosition()
    onUpdate?()
  }

  public func togglePlayback() {
    isPlaying ? pause() : play()
  }

  /// Jumps by `seconds`, staying inside the video.
  public func skip(by seconds: Double) {
    let length = knownDuration
    guard length > 0 else { return }
    seek(toSeconds: min(max(0, currentTime + seconds), length))
  }

  /// Seeks to a time; before the item is ready, the seek waits for it.
  public func seek(toSeconds seconds: Double) {
    request(Seek(seconds: max(0, seconds), exact: true))
  }

  /// Seeks to a fraction of the video. While a scrub is still moving, a loose seek lands on
  /// a nearby keyframe so the picture keeps up; the final seek is exact.
  public func seek(to fraction: Double, exact: Bool = true) {
    let length = knownDuration
    guard length > 0 else { return }
    request(Seek(seconds: length * max(0, min(1, fraction)), exact: exact))
  }

  private func request(_ seek: Seek) {
    guard !isStopped else { return }
    nextSeek = seek
    runNextSeek()
    onUpdate?()
  }

  private func runNextSeek() {
    guard !isStopped, let seek = nextSeek, player.currentItem?.status == .readyToPlay else { return }
    if let activeSeek {
      guard activeSeek.seek.id != seek.id else { return }
      if !seek.exact, activeSeek.started.duration(to: .now) < Self.scrubSeekPatience { return }
    }
    activeSeek = (seek, .now)
    let tolerance = seek.exact ? CMTime.zero : CMTime(seconds: 0.5, preferredTimescale: 600)
    player.seek(
      to: CMTime(seconds: seek.seconds, preferredTimescale: 600), toleranceBefore: tolerance, toleranceAfter: tolerance
    ) { [weak self] _ in
      Task { @MainActor [weak self] in
        // A seek that was overtaken ends too; only the newest one counts.
        guard let self, activeSeek?.seek.id == seek.id else { return }
        activeSeek = nil
        if nextSeek?.id == seek.id { nextSeek = nil }
        runNextSeek()
        if startsAfterSeek, self.nextSeek == nil { start() }
        onUpdate?()
      }
    }
  }

  public func stop() {
    guard !isStopped else { return }
    reportPosition()
    isStopped = true
    wantsPlay = false
    startsAfterSeek = false
    observations.forEach { $0.invalidate() }
    observations.removeAll()
    if let endObserver {
      NotificationCenter.default.removeObserver(endObserver)
      self.endObserver = nil
    }
    if let timeObserver {
      player.removeTimeObserver(timeObserver)
      self.timeObserver = nil
    }
    player.pause()
    player.replaceCurrentItem(with: nil)
    stream?.close()
    releaseSession()
  }

  isolated deinit {
    stop()
  }

  // MARK: - Position

  /// An unloaded or failed video says nothing about where it was left.
  private func reportPosition() {
    guard let positionKey, !isStopped, !isFailed, duration > 0, player.currentItem?.status == .readyToPlay else { return }
    lastReport = currentTime
    positions.report(positionKey, time: currentTime, duration: duration)
  }

  private func reportPositionWhilePlaying() {
    guard player.timeControlStatus == .playing, nextSeek == nil else { return }
    if let lastReport, abs(currentTime - lastReport) < MediaPlaybackPositionStore.saveInterval { return }
    reportPosition()
  }

  // MARK: - Observation

  private func observe() {
    observations.append(player.observe(\.timeControlStatus, options: [.new]) { [weak self] _, change in
      let status = change.newValue
      Task { @MainActor [weak self] in
        guard let self else { return }
        updateSession(observedStatus: status)
        if status == .paused { reportPosition() }
        onUpdate?()
      }
    })
    // System controls change these on the player itself; the next video should follow them too.
    observations.append(player.observe(\.isMuted, options: [.new]) { [weak self] _, _ in
      Task { @MainActor [weak self] in
        guard let self, !isStopped else { return }
        Self.prefersMuted = player.isMuted
        updateSession()
        onUpdate?()
      }
    })
    observations.append(player.observe(\.defaultRate, options: [.new]) { [weak self] _, _ in
      Task { @MainActor [weak self] in
        guard let self, !isStopped else { return }
        Self.preferredRate = player.defaultRate
        onUpdate?()
      }
    })
    observations.append(player.observe(\.status, options: [.new]) { [weak self] _, change in
      guard change.newValue == .failed else { return }
      Task { @MainActor [weak self] in self?.updateSession() }
    })
    if let item = player.currentItem {
      observations.append(item.observe(\.status, options: [.new]) { [weak self] _, _ in
        Task { @MainActor [weak self] in
          guard let self else { return }
          runNextSeek()
          updateSession()
          onUpdate?()
        }
      })
      endObserver = NotificationCenter.default.addObserver(
        forName: AVPlayerItem.didPlayToEndTimeNotification,
        object: item,
        queue: .main
      ) { [weak self] _ in
        MainActor.assumeIsolated {
          guard let self, !self.isStopped else { return }
          if self.loops {
            self.player.seek(to: .zero)
            self.start()
            return
          }
          self.player.pause()
          self.reportPosition()
          self.updateSession()
          self.onUpdate?()
        }
      }
    }
    timeObserver = player.addPeriodicTimeObserver(
      forInterval: CMTime(seconds: 0.25, preferredTimescale: 600),
      queue: .main
    ) { [weak self] _ in
      MainActor.assumeIsolated {
        self?.reportPositionWhilePlaying()
        self?.onUpdate?()
      }
    }
  }

  #if os(iOS)
  // MARK: - Audio session

  private var isStartingSession: Bool { sessionIsStarting }

  private func updateSession(observedStatus: AVPlayer.TimeControlStatus? = nil) {
    guard !isStopped else { return }
    // A failed item can remain waiting with a desired nonzero rate.
    guard !isFailed else {
      if player.timeControlStatus != .paused { player.pause() }
      releaseSession()
      return
    }
    // Playback can be requested while track inspection is pending.
    guard let hasAudio else {
      if player.timeControlStatus != .paused { player.pause() }
      releaseSession()
      return
    }
    guard hasAudio, !player.isMuted else {
      releaseSession()
      return
    }
    if sessionIsStarting {
      if observedStatus == .paused {
        if pauseForActivation { pauseForActivation = false } else { releaseSession() }
      } else {
        pauseUntilActivation()
      }
      return
    }
    // Buffering is still an active playback request; keep ownership until paused.
    guard player.timeControlStatus != .paused || startsAfterSeek else {
      if keepsSessionWhilePaused, let sessionToken {
        // Picture in Picture keeps it for its play button, but anything else that asks gets it:
        // a voice message, recording, Grid or another video.
        InlineAudioSession.shared.yieldWhenAsked(sessionToken) { [weak self] in self?.releaseSession() }
      } else {
        releaseSession()
      }
      return
    }
    if !acquireSession() {
      pauseUntilActivation()
    }
  }

  /// Returns true when playback may start now. When the session is still activating,
  /// playback starts on its own once activation finishes.
  private func acquireSession() -> Bool {
    guard !isFailed else {
      if player.timeControlStatus != .paused { player.pause() }
      releaseSession()
      return false
    }
    guard let hasAudio else { return false }
    guard hasAudio, !player.isMuted else {
      releaseSession()
      return true
    }
    let session = InlineAudioSession.shared
    if let sessionToken, session.owns(sessionToken) {
      session.keep(sessionToken)
      return !sessionIsStarting
    }

    do {
      let token = try session.acquire(.video)
      sessionToken = token
      sessionIsStarting = true
      pauseUntilActivation()
      Task { @MainActor [weak self] in
        do {
          try await session.activate(token, category: .playback, mode: .moviePlayback)
          guard let self, !self.isStopped, self.sessionToken == token, self.sessionIsStarting,
                session.owns(token), !Task.isCancelled, self.hasAudio == true, !self.player.isMuted,
                !self.isFailed
          else {
            session.release(token)
            if let self, self.sessionToken == token { self.releaseSession() }
            return
          }
          self.sessionIsStarting = false
          self.pauseForActivation = false
          self.start()
        } catch {
          session.release(token)
          guard let self, !self.isStopped, self.sessionToken == token else { return }
          self.releaseSession()
          self.player.pause()
          if !(error is CancellationError) { self.report(error) }
        }
      }
      return false
    } catch {
      releaseSession()
      report(error)
      return false
    }
  }

  private func pauseUntilActivation() {
    guard player.timeControlStatus != .paused else { return }
    if sessionIsStarting { pauseForActivation = true }
    player.pause()
  }

  private func releaseSession() {
    sessionIsStarting = false
    pauseForActivation = false
    guard let sessionToken else { return }
    self.sessionToken = nil
    InlineAudioSession.shared.release(sessionToken)
  }

  private func report(_ error: any Error) {
    Log.shared.warning("Failed to acquire audio session for video: \(error.localizedDescription)")
    onAudioDenied?(error)
  }
  #else
  // MARK: - Other audio

  private var isStartingSession: Bool { false }
  /// What the player last did, so a stall that recovers is not a new start.
  private var lastStatus: AVPlayer.TimeControlStatus = .paused
  private var wasMuted: Bool?
  /// Started or unmuted, and not yet playing: the sound is taken once frames move.
  private var takesSoundWhenPlaying = false

  /// The last one started wins: the video takes the sound once it really plays after being
  /// started or unmuted, by any control (`AVPlayerView`'s and Picture in Picture's too), and
  /// audio that starts later pauses it (`pauseForOtherAudio`), even while it is still loading.
  /// Buffering, a stall and muting take nothing.
  private func updateSession(observedStatus _: AVPlayer.TimeControlStatus? = nil) {
    let status = player.timeControlStatus
    let unmuted = wasMuted == true && !player.isMuted
    if status == .paused || player.isMuted || isStopped || isFailed {
      takesSoundWhenPlaying = false
    } else if lastStatus == .paused || unmuted {
      takesSoundWhenPlaying = true
      claimSound()
    }
    lastStatus = status
    wasMuted = player.isMuted
    guard takesSoundWhenPlaying, status == .playing else { return }
    takesSoundWhenPlaying = false
    pauseOtherAudio()
  }

  /// Playback waits on nothing here; the player's status decides when the sound is taken.
  private func acquireSession() -> Bool {
    guard !isFailed else { return false }
    claimSound()
    return true
  }

  /// Marks this video as the one audio that starts from now on pauses.
  private func claimSound() {
    guard hasAudio != false, !player.isMuted else { return }
    Self.audible = self
  }

  private func pauseOtherAudio() {
    guard hasAudio != false, !player.isMuted else { return }
    Self.audible = self
    if SharedAudioPlayer.shared.state.isPlaying { SharedAudioPlayer.shared.pause() }
    AudioPlaybackCenter.shared.yieldSystemControls()
  }

  /// The video that last took, or is about to take, the sound.
  private static weak var audible: MediaVideoPlayer?

  /// Pauses the video that took the sound, or is loading to take it, if it still has sound;
  /// audio has started.
  static func pauseForOtherAudio() {
    guard let video = audible, !video.isStopped, video.hasAudio != false, !video.player.isMuted, video.isPlaying
    else { return }
    video.pause()
  }

  private func releaseSession() {}
  #endif
}
