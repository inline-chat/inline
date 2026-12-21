import AVFoundation
import Foundation
import Observation

/// The only loaded-player and playback-position owner. Message admission lives in the app adapter.
@MainActor
@Observable
public final class AudioPlaybackCenter {
  public static let shared = AudioPlaybackCenter(usesSystemIntegration: true)

  public private(set) var item: AudioPlaybackItem?
  /// The local file being played; nil for audio that plays while it downloads.
  public private(set) var sourceURL: URL?
  /// The current audio plays while it downloads, and keeps doing so once the file is complete.
  public private(set) var isStreaming = false
  public private(set) var display: AudioPlaybackDisplay?
  public private(set) var openTarget: AudioPlaybackOpenTarget?
  public private(set) var isPlaying = false
  public private(set) var isStarting = false
  /// Playing, but waiting for more of the audio to arrive.
  public private(set) var isBuffering = false
  public private(set) var currentTime: TimeInterval = 0
  /// 0 until it is known: streamed audio loads it after playback was asked for.
  public private(set) var duration: TimeInterval = 0
  public private(set) var playbackRate: Float
  public private(set) var volume: Float
  public private(set) var playbackError: String?

  @ObservationIgnored public var canResume: () -> Bool = { true }
  @ObservationIgnored public var onUserIntent: (() -> Void)?
  @ObservationIgnored public var onAudioTakeover: ((InlineAudioSession.Owner) -> Void)?
  /// Called once audio that started or resumed can be heard, never when it failed to. On macOS,
  /// which has no audio session to share, a video playing with sound pauses here.
  @ObservationIgnored public var didStartPlaying: (() -> Void)?
  @ObservationIgnored private var announcesStart = false
  /// Called with where the current audio is: while it plays, when it pauses, before it is
  /// replaced or closed, and at its end.
  @ObservationIgnored public var onPosition: ((AudioPlaybackItem, _ time: TimeInterval, _ duration: TimeInterval) -> Void)?
  @ObservationIgnored public var positionReportInterval: TimeInterval = 2
  /// Called when audio that was admitted fails by itself later, which no caller is waiting on.
  @ObservationIgnored public var onFailure: ((AudioPlaybackItem, _ message: String) -> Void)?
  @ObservationIgnored private let fileEngine: any AudioPlaybackEngine
  @ObservationIgnored private let streamEngine: any AudioStreamPlaybackEngine
  /// The engine holding the current audio.
  @ObservationIgnored private var engine: any AudioPlaybackEngine
  @ObservationIgnored private let userDefaults: UserDefaults
  @ObservationIgnored private let audioSession: InlineAudioSession
  @ObservationIgnored private var sessionToken: InlineAudioSession.Token?
  @ObservationIgnored private var progressTimer: Timer?
  @ObservationIgnored private var positionTimer: Timer?
  @ObservationIgnored private var progressVisible = true
  @ObservationIgnored private var revision: UInt64 = 0
  @ObservationIgnored private var interruptionIntent: (item: AudioPlaybackItem, revision: UInt64)?
  @ObservationIgnored private var hasPlayed = false
  @ObservationIgnored private var permitsSystemControls = false
  @ObservationIgnored private var systemIntegration: AudioPlaybackSystem?

  private static let playbackRateDefaultsKey = "inline.sharedAudioPlayer.playbackRate"
  private static let volumeDefaultsKey = "inline.sharedAudioPlayer.volume"

  public var state: AudioPlaybackState {
    AudioPlaybackState(item: item, sourceURL: sourceURL, display: display, openTarget: openTarget,
                       isPlaying: isPlaying, currentTime: currentTime, duration: duration,
                       playbackRate: playbackRate, volume: volume,
                       isBuffering: isBuffering, isStreaming: isStreaming)
  }

  public init(
    engine: any AudioPlaybackEngine = AVAudioPlayerPlaybackEngine(),
    streamEngine: any AudioStreamPlaybackEngine = AVPlayerPlaybackEngine(),
    userDefaults: UserDefaults = .standard,
    audioSession: InlineAudioSession = .shared,
    usesSystemIntegration: Bool = false
  ) {
    fileEngine = engine
    self.streamEngine = streamEngine
    self.engine = engine
    self.userDefaults = userDefaults
    self.audioSession = audioSession
    playbackRate = Self.storedPlaybackRate(userDefaults: userDefaults)
    #if os(iOS)
    volume = 1
    #else
    volume = Self.storedVolume(userDefaults: userDefaults)
    #endif
    observe(engine)
    observe(streamEngine)
    streamEngine.onUpdate = { [weak self] in self?.streamUpdated() }
    guard usesSystemIntegration else { return }
    systemIntegration = AudioPlaybackSystem(center: self)
    #if os(iOS)
    audioSession.willAcquire = { [weak self] owner in
      guard let self, owner != .voice else { return }
      if owner == .recording { close() } else { pause() }
      yieldSystemControls()
      onAudioTakeover?(owner)
    }
    #endif
  }

  private func observe(_ observed: any AudioPlaybackEngine) {
    observed.onFinish = { [weak self, weak observed] duration in
      guard let self, engine === observed else { return }
      finish(duration: duration)
    }
    observed.onFailure = { [weak self, weak observed] in
      guard let self, engine === observed else { return }
      fail()
    }
  }

  public typealias Completion = @MainActor (Result<Void, Error>) -> Void

  /// Returns after admission. On iOS, completion reports the actual asynchronous start.
  /// Playback begins at `startTime`, where the audio was left.
  public func play(fileURL: URL, item: AudioPlaybackItem, presentation: AudioPlaybackPresentation,
                   startTime: TimeInterval = 0, completion: Completion? = nil) throws {
    try loadAudio(.file(fileURL), item: item, presentation: presentation, startTime: startTime)
    try resume(completion: completion)
  }

  /// Plays audio while it downloads. The stream belongs to the center from here on: it is kept
  /// alive while it is current, and closed when playback stops or moves to something else.
  public func play(stream: AudioPlaybackStream, item: AudioPlaybackItem, presentation: AudioPlaybackPresentation,
                   startTime: TimeInterval = 0, completion: Completion? = nil) throws {
    try loadAudio(.stream(stream), item: item, presentation: presentation, startTime: startTime)
    try resume(completion: completion)
  }

  public func toggleOrPlay(fileURL: URL, item: AudioPlaybackItem, presentation: AudioPlaybackPresentation,
                           startTime: TimeInterval = 0, completion: Completion? = nil) throws {
    if isLoaded(item, from: fileURL) { try toggleCurrentPlayback(completion: completion) }
    else {
      try play(fileURL: fileURL, item: item, presentation: presentation, startTime: startTime, completion: completion)
    }
  }

  /// Loads a paused selection without preparing playback hardware or acquiring the audio session.
  public func prepare(fileURL: URL, item: AudioPlaybackItem, presentation: AudioPlaybackPresentation,
                      startTime: TimeInterval = 0) throws {
    guard !isLoaded(item, from: fileURL) else { return }
    try loadAudio(.file(fileURL), item: item, presentation: presentation, startTime: startTime)
  }

  /// A stream goes on as it is once its file is complete, so the new file is not another source.
  private func isLoaded(_ item: AudioPlaybackItem, from fileURL: URL) -> Bool {
    self.item == item && (isStreaming || sourceURL == fileURL)
  }

  public func pause() {
    registerIntent()
    pauseEngine()
  }

  public func close() {
    reportPosition()
    unload()
  }

  /// Another player in the app takes the media keys and Now Playing, as a video viewer does.
  /// Resuming the audio takes them back.
  public func yieldSystemControls() {
    guard permitsSystemControls else { return }
    permitsSystemControls = false
    updateSystemPresentation()
  }

  private func finish(duration: TimeInterval) {
    // The player may already have gone back to the beginning.
    if let item { onPosition?(item, duration, duration) }
    unload()
  }

  /// Reports no position: a failed player no longer knows where it was.
  private func fail() {
    guard let item else { return }
    unload()
    setPlaybackError(AudioPlaybackError.preparationFailed, kind: item.kind)
    if let playbackError { onFailure?(item, playbackError) }
  }

  private func unload() {
    registerIntent()
    stopProgressTimer()
    stopPositionTimer()
    engine.stop()
    item = nil
    sourceURL = nil
    isStreaming = false
    display = nil
    openTarget = nil
    isPlaying = false
    isStarting = false
    isBuffering = false
    currentTime = 0
    duration = 0
    hasPlayed = false
    permitsSystemControls = false
    playbackError = nil
    releaseSession()
    updateSystemPresentation()
  }

  @discardableResult
  public func seek(to progress: Double) -> Bool {
    guard progress.isFinite, duration.isFinite, duration > 0 else { return false }
    return seek(toTime: min(max(progress, 0), 1) * duration)
  }

  @discardableResult
  public func seek(toTime time: TimeInterval) -> Bool {
    guard item != nil, time.isFinite, engine.duration.isFinite, engine.duration > 0 || isStreaming else { return false }
    registerIntent()
    let wasPlaying = isPlaying
    let end = engine.duration > 0 ? engine.duration : .infinity
    engine.currentTime = min(max(time, 0), end)
    syncPlaybackState()
    if wasPlaying, duration > 0, currentTime >= duration { close() }
    else { updateSystemPresentation() }
    return true
  }

  /// Jumps by `seconds` from where playback is, staying inside the audio.
  @discardableResult
  public func skip(by seconds: TimeInterval) -> Bool {
    seek(toTime: engine.currentTime + seconds)
  }

  public func toggleCurrentPlayback(completion: Completion? = nil) throws {
    if isPlaying || isStarting {
      pause()
      completion?(.success(()))
    } else { try resume(completion: completion) }
  }

  public func resume(completion: Completion? = nil) throws {
    guard !isPlaying else { completion?(.success(())); return }
    registerIntent()
    guard item != nil, canResume() else { throw AudioPlaybackError.playbackUnavailable }
    #if os(iOS)
    if let denial = audioSession.voiceDenial {
      setPlaybackError(denial, kind: item?.kind ?? .voice)
      throw denial
    }
    #endif
    if audioSession.requiresNativeTransition {
      let token = try audioSession.acquire(.voice)
      sessionToken = token
      isStarting = true
      let attemptRevision = revision
      let attemptItem = item
      let attemptURL = sourceURL
      let audioSession = audioSession
      updateSystemPresentation()
      Task { @MainActor [weak self] in
        do {
          try await audioSession.activate(token, configuration: .voicePlayback)
          guard let self, revision == attemptRevision, item == attemptItem, sourceURL == attemptURL,
                sessionToken == token, audioSession.owns(token), canResume(), !Task.isCancelled
          else {
            audioSession.release(token)
            if let self, sessionToken == token {
              sessionToken = nil
              isStarting = false
              updateSystemPresentation()
            }
            completion?(.failure(CancellationError()))
            return
          }
          try startEngine()
          completion?(.success(()))
        } catch {
          audioSession.release(token)
          guard let self, revision == attemptRevision, item == attemptItem, sourceURL == attemptURL,
                sessionToken == token
          else {
            completion?(.failure(CancellationError()))
            return
          }
          sessionToken = nil
          failStart(error)
          completion?(.failure(error))
        }
      }
      return
    }
    // macOS has no process AVAudioSession transition and retains synchronous player controls.
    do {
      try startEngine()
      completion?(.success(()))
    } catch {
      failStart(error)
      throw error
    }
  }

  private func startEngine() throws {
    if engine.duration > 0, engine.currentTime >= engine.duration { engine.currentTime = 0 }
    applyStoredPlaybackControls()
    // These player controls stay on MainActor, after owned native activation has completed.
    try engine.prepare()
    guard engine.play() else { throw AudioPlaybackError.playbackUnavailable }
    playbackError = nil
    isStarting = false
    isPlaying = true
    hasPlayed = true
    permitsSystemControls = true
    syncPlaybackState()
    if progressVisible { startProgressTimer() }
    startPositionTimer()
    updateSystemPresentation()
    announcesStart = true
    announceStartIfAudible()
  }

  /// Only audio that can be heard takes the sound from a video: a stream still waiting for data
  /// is announced once it plays, and one that never does takes nothing.
  private func announceStartIfAudible() {
    guard announcesStart, isPlaying, engine.isAudible else { return }
    announcesStart = false
    didStartPlaying?()
  }

  private func failStart(_ error: Error) {
    engine.pause()
    isStarting = false
    isPlaying = false
    isBuffering = false
    releaseSession()
    setPlaybackError(error, kind: item?.kind ?? .voice)
    updateSystemPresentation()
  }

  public func setPlaybackRate(_ rate: Float) {
    guard rate.isFinite else { return }
    let clamped = min(max(rate, 0.5), 2)
    guard playbackRate != clamped else { return }
    // A rate-only change updates the admitted start; it does not replace its transport intent.
    if isStarting { interruptionIntent = nil }
    else { registerIntent(notifyAdapter: false) }
    syncPlaybackState()
    playbackRate = clamped
    userDefaults.set(Double(clamped), forKey: Self.playbackRateDefaultsKey)
    engine.playbackRate = clamped
    updateSystemPresentation()
  }

  public func setVolume(_ volume: Float) {
    #if !os(iOS)
    guard volume.isFinite else { return }
    let clamped = min(max(volume, 0), 1)
    guard self.volume != clamped else { return }
    self.volume = clamped
    userDefaults.set(Double(clamped), forKey: Self.volumeDefaultsKey)
    engine.volume = clamped
    #endif
  }

  public func previewVolume(_ volume: Float) {
    #if !os(iOS)
    guard volume.isFinite else { return }
    engine.volume = min(max(volume, 0), 1)
    #endif
  }

  public func isCurrent(_ item: AudioPlaybackItem) -> Bool { self.item == item }

  /// UI clock only. Background audio continues; system timing extrapolates from event snapshots.
  public func setProgressVisible(_ visible: Bool) {
    progressVisible = visible
    if visible {
      syncPlaybackState()
      if isPlaying { startProgressTimer() }
      updateSystemPresentation()
    } else { stopProgressTimer() }
  }

  public enum RemoteCommand: Sendable {
    case play, pause, toggle, seek(TimeInterval), skip(TimeInterval), rate(Float), stop
  }

  public var remoteCommandIdentity: AudioPlaybackCommandIdentity? {
    guard let item, hasPlayed, permitsSystemControls else { return nil }
    return AudioPlaybackCommandIdentity(item: item, revision: revision)
  }

  @discardableResult
  public func handleRemoteCommand(_ command: RemoteCommand, expectedIdentity: AudioPlaybackCommandIdentity) -> Bool {
    guard remoteCommandIdentity == expectedIdentity, canResume(),
          audioSession.voiceDenial == nil else { return false }
    do {
      switch command {
      // Success admits an asynchronous start; hardware failure is projected by the core completion.
      case .play: if !isPlaying && !isStarting { try resume() }
      case .pause: pause()
      case .toggle: try toggleCurrentPlayback()
      case let .seek(time): return seek(toTime: time)
      case let .skip(seconds): return skip(by: seconds)
      case let .rate(rate): setPlaybackRate(rate)
      case .stop: close()
      }
      return true
    } catch { return false }
  }

  public func interruptionBegan() {
    if isStarting {
      pause()
      interruptionIntent = nil
      return
    }
    guard let item, isPlaying else { interruptionIntent = nil; return }
    pauseEngine()
    interruptionIntent = (item, revision)
  }

  public func interruptionEnded(shouldResume: Bool, outputAvailable: Bool) {
    defer { interruptionIntent = nil }
    guard shouldResume, outputAvailable, let intent = interruptionIntent,
          intent.item == item, intent.revision == revision, canResume(), audioSession.voiceDenial == nil
    else { return }
    try? resume()
  }

  public func outputWasRemoved() { pause() }

  public func mediaServicesWereReset() {
    // The players are gone, and with them the position; the last report stands.
    unload()
    audioSession.invalidate()
  }

  private enum Source {
    case file(URL)
    case stream(AudioPlaybackStream)
  }

  private func loadAudio(
    _ source: Source, item: AudioPlaybackItem, presentation: AudioPlaybackPresentation, startTime: TimeInterval
  ) throws {
    close()
    playbackError = nil
    switch source {
    case let .file(fileURL):
      engine = fileEngine
      do {
        try engine.load(contentsOf: fileURL)
        guard engine.duration.isFinite, engine.duration > 0 else { throw AudioPlaybackError.preparationFailed }
      } catch {
        engine.stop()
        setPlaybackError(AudioPlaybackError.preparationFailed, kind: item.kind)
        throw error
      }
      sourceURL = fileURL
    case let .stream(stream):
      // Its duration arrives once the first bytes do, and a failure comes through the engine.
      engine = streamEngine
      streamEngine.load(stream)
      isStreaming = true
    }
    applyStoredPlaybackControls()
    if startTime > 0, startTime.isFinite, engine.duration <= 0 || startTime < engine.duration {
      engine.currentTime = startTime
    }
    // A valid loaded item exists even if session activation, preparation or play will fail.
    self.item = item
    display = presentation.display
    openTarget = presentation.openTarget
    syncPlaybackState()
  }

  /// The stream loaded, learned its duration, or started or stopped waiting for data.
  private func streamUpdated() {
    guard item != nil, isStreaming else { return }
    let wasBuffering = isBuffering
    let oldDuration = duration
    syncPlaybackState()
    announceStartIfAudible()
    // The system extrapolates the elapsed time, so it has to know when playback waits.
    if isBuffering != wasBuffering || duration != oldDuration { updateSystemPresentation() }
  }

  private func reportPosition() {
    guard let item, engine.duration.isFinite, engine.duration > 0 else { return }
    onPosition?(item, engine.currentTime, engine.duration)
  }

  private func setPlaybackError(_ error: any Error, kind: AudioPlaybackItem.Kind) {
    playbackError = AudioPlaybackError.message(for: error, kind: kind)
  }

  private func registerIntent(notifyAdapter: Bool = true) {
    revision &+= 1
    interruptionIntent = nil
    if isStarting {
      isStarting = false
      releaseSession()
    }
    if notifyAdapter { onUserIntent?() }
  }

  private func pauseEngine() {
    engine.pause()
    stopProgressTimer()
    stopPositionTimer()
    syncPlaybackState()
    isPlaying = false
    reportPosition()
    releaseSession()
    updateSystemPresentation()
  }

  private func releaseSession() {
    guard let token = sessionToken else { return }
    sessionToken = nil
    audioSession.release(token)
  }

  private func startProgressTimer() {
    stopProgressTimer()
    progressTimer = Timer.scheduledTimer(withTimeInterval: 0.1, repeats: true) { [weak self] _ in
      Task { @MainActor [weak self] in self?.syncPlaybackState() }
    }
  }

  private func stopProgressTimer() { progressTimer?.invalidate(); progressTimer = nil }

  /// Separate from the progress timer, which stops while no UI is visible.
  private func startPositionTimer() {
    stopPositionTimer()
    let timer = Timer.scheduledTimer(withTimeInterval: positionReportInterval, repeats: true) { [weak self] _ in
      Task { @MainActor [weak self] in
        guard let self, isPlaying else { return }
        reportPosition()
      }
    }
    timer.tolerance = positionReportInterval / 4
    positionTimer = timer
  }

  private func stopPositionTimer() { positionTimer?.invalidate(); positionTimer = nil }

  private func syncPlaybackState() {
    guard item != nil else { return }
    currentTime = engine.currentTime
    if duration != engine.duration { duration = engine.duration }
    let buffers = isPlaying && engine.isBuffering
    if isBuffering != buffers { isBuffering = buffers }
    // Transport events own this flag. The OS can stop AVAudioPlayer before its
    // interruption notification, so a clock sample must not erase resume intent.
  }

  public func clearPlaybackError() { playbackError = nil }

  private func applyStoredPlaybackControls() {
    engine.playbackRate = playbackRate
    engine.volume = volume
  }

  private func updateSystemPresentation() {
    systemIntegration?.update(eligible: item != nil && hasPlayed && permitsSystemControls)
  }

  private static func storedPlaybackRate(userDefaults: UserDefaults) -> Float {
    let value = userDefaults.double(forKey: playbackRateDefaultsKey)
    guard value.isFinite, value > 0 else { return 1 }
    return min(max(Float(value), 0.5), 2)
  }

  private static func storedVolume(userDefaults: UserDefaults) -> Float {
    let value = userDefaults.double(forKey: volumeDefaultsKey)
    guard userDefaults.object(forKey: volumeDefaultsKey) != nil, value.isFinite else { return 1 }
    return min(max(Float(value), 0), 1)
  }
}
