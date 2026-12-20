import Combine
import Foundation
import InlineKit

/// One voice message's playback and download, for the view that shows it.
@MainActor
final class VoiceMessageModel {
  enum Action: Equatable {
    case play
    case pause
    case download
    case cancelDownload
    case retryDownload
  }

  struct State: Equatable {
    var action: Action = .play
    /// Set while a transfer of known size runs.
    var downloadProgress: Double?
    /// The shared player has this message loaded, playing or paused.
    var isCurrent = false
    var isPlaying = false
    var currentTime: TimeInterval = 0
    var duration: TimeInterval = 0
    var rate: Float = 1

    var progress: Double {
      guard isCurrent, duration > 0 else { return 0 }
      return min(max(currentTime / duration, 0), 1)
    }

    /// Real seconds until the end at the current speed.
    var remaining: TimeInterval? {
      guard isPlaying, duration > 0, rate > 0 else { return nil }
      return (duration - currentTime) / Double(rate)
    }
  }

  private(set) var state = State()
  var onChange: (() -> Void)?

  private(set) var message: Message?
  private var item: AudioPlaybackItem?
  private var localURL: URL?
  private var progress: DownloadProgress?
  private var didFail = false
  private var autoDownloadedVoiceID: Int64?
  /// Invalidates a download's completion once the view shows another voice message.
  private var revision = 0
  private var playerSubscription: AnyCancellable?
  private var progressSubscription: AnyCancellable?

  private var player: SharedAudioPlayer { .shared }
  private var voiceID: Int64? { message?.voiceRemoteId }

  var levels: Data { message?.voiceContent?.waveform ?? Data() }

  func configure(message: Message) {
    let previous = item
    let previousVoiceID = voiceID
    self.message = message
    item = message.voiceContent.map {
      AudioPlaybackItem(kind: .voice, chatId: message.chatId, messageId: message.messageId, mediaId: $0.voiceID)
    }
    if item != previous || voiceID != previousVoiceID {
      revision += 1
      localURL = nil
      progress = nil
      didFail = false
      if progressSubscription != nil { subscribeToProgress() }
    }
    resolveLocalFile()
    refresh()
    if playerSubscription != nil { autoDownloadIfNeeded() }
  }

  /// Follows the player and the download while the view is on screen.
  func start() {
    guard playerSubscription == nil else { return }
    // The publishers send before the player's own properties change, so use what they send.
    playerSubscription = player.$state
      .combineLatest(player.$isStartingPlayback)
      .sink { [weak self] state, isStarting in
        MainActor.assumeIsolated { self?.playerChanged(state, isStarting: isStarting) }
      }
    subscribeToProgress()
    resolveLocalFile()
    refresh()
    autoDownloadIfNeeded()
  }

  func stop() {
    playerSubscription = nil
    progressSubscription = nil
  }

  // MARK: - Actions

  func performAction() {
    guard let message else { return }
    didFail = false
    resolveLocalFile()
    #if os(iOS)
    if localURL == nil, let voiceID, isDownloading {
      player.cancelVoiceSelection(mediaID: voiceID)
      progress = nil
    } else {
      player.requestVoicePlayback(for: message, fileURLOverride: localURL)
    }
    #else
    if let localURL {
      play(message, from: localURL)
    } else if let voiceID, isDownloading {
      FileDownloader.shared.cancelVoiceDownload(voiceId: voiceID)
      progress = nil
    } else {
      download(autoplay: true)
    }
    #endif
    refresh()
  }

  /// Moves playback, loading the message paused at that point when it isn't the current one.
  func seek(to progress: Double) {
    guard let message else { return }
    if !state.isCurrent {
      resolveLocalFile()
      guard let localURL else { return }
      do {
        try player.prepareVoice(for: message, fileURLOverride: localURL)
      } catch {
        report(error)
        return
      }
    }
    player.seekVoice(to: progress, for: message)
  }

  var canSeek: Bool { state.isCurrent || localURL != nil }

  private func play(_ message: Message, from url: URL) {
    do {
      try player.toggleVoicePlayback(for: message, fileURLOverride: url)
    } catch {
      report(error)
    }
  }

  private func report(_ error: Error) {
    #if os(iOS)
    player.reportPlaybackError(error)
    #else
    didFail = true
    refresh()
    #endif
  }

  // MARK: - Download

  private var isDownloading: Bool {
    // The file can be playable a moment before its download is marked finished.
    guard localURL == nil, let voiceID else { return false }
    return FileDownloader.shared.isVoiceDownloadActive(voiceId: voiceID)
  }

  private func autoDownloadIfNeeded() {
    guard let voiceID, let voice = message?.voiceContent else { return }
    guard localURL == nil, !isDownloading, autoDownloadedVoiceID != voiceID else { return }
    guard AutoDownloadPolicy.shouldDownload(kind: .voice, sizeBytes: voice.size > 0 ? voice.size : nil) else { return }
    autoDownloadedVoiceID = voiceID
    download(autoplay: false)
  }

  /// `autoplay` means the user asked to hear it; otherwise the download is automatic and fails quietly.
  private func download(autoplay: Bool) {
    guard let message, voiceID != nil else { return }
    didFail = false
    let revision = revision
    FileDownloader.shared.downloadVoice(
      message: message,
      priority: autoplay ? .userInitiated : .visible
    ) { [weak self] result in
      guard let self, self.revision == revision else { return }
      progress = nil
      switch result {
      case let .success(url):
        localURL = url
        if autoplay { play(message, from: url) }
      case let .failure(error):
        didFail = autoplay && !FileDownloader.isCancellation(error)
      }
      refresh()
    }
    refresh()
  }

  private func subscribeToProgress() {
    progressSubscription = nil
    guard let voiceID else { return }
    progress = FileDownloader.shared.currentVoiceProgress(voiceId: voiceID)
    progressSubscription = FileDownloader.shared.voiceProgressPublisher(voiceId: voiceID)
      .sink { [weak self] progress in
        MainActor.assumeIsolated {
          guard let self else { return }
          self.progress = progress
          self.refresh()
        }
      }
  }

  private func resolveLocalFile() {
    if let localURL, FileManager.default.fileExists(atPath: localURL.path) { return }
    let stored = message?.voiceLocalURL
    localURL = stored.flatMap { FileManager.default.fileExists(atPath: $0.path) ? $0 : nil }
    if localURL != nil {
      progress = nil
      didFail = false
    }
  }

  // MARK: - State

  private func playerChanged(_ playback: AudioPlaybackState, isStarting: Bool) {
    // Every voice row on screen hears every tick; only the one playing has work to do.
    guard state.isCurrent || (item != nil && playback.item == item) else { return }
    refresh(playback: playback, isStarting: isStarting)
  }

  private func refresh() {
    refresh(playback: player.state, isStarting: player.isStartingPlayback)
  }

  private func refresh(playback: AudioPlaybackState, isStarting: Bool) {
    var next = State()
    let isCurrent = item != nil && playback.item == item
    let length = TimeInterval(message?.voiceContent?.duration ?? 0)
    next.isCurrent = isCurrent
    next.isPlaying = isCurrent && playback.isPlaying
    next.duration = isCurrent && playback.duration > 0 ? playback.duration : length
    next.currentTime = isCurrent ? playback.currentTime : 0
    next.rate = playback.playbackRate

    if isCurrent || localURL != nil {
      // Starting counts as playing, so the button answers at once.
      next.action = isCurrent && (playback.isPlaying || isStarting) ? .pause : .play
      if didFail, !isCurrent { next.action = .retryDownload }
    } else if isDownloading {
      next.action = .cancelDownload
      if let progress, progress.error == nil, !progress.isComplete, progress.totalBytes > 0 {
        next.downloadProgress = progress.progress
      }
    } else {
      let failed = progress?.error.map { !FileDownloader.isCancellation($0) } ?? false
      next.action = didFail || failed ? .retryDownload : .download
    }

    guard next != state else { return }
    state = next
    onChange?()
  }
}
