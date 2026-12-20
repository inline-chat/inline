import Foundation
import ImageIO
import MediaPlayer
#if os(iOS)
import AVFAudio
import Combine
import UIKit
#else
import AppKit
#endif

/// Publishes the playing audio to the system (the Lock Screen, Control Center and media keys) and
/// takes its commands. Updates are event driven; the system extrapolates the elapsed time.
@MainActor
final class AudioPlaybackSystem {
  /// Long enough that a jump of `skipInterval` is worth a button.
  private static let skippableDuration: TimeInterval = 60
  private static let skipInterval: TimeInterval = 15
  private static let playbackRates: [Float] = [0.75, 1, 1.25, 1.5, 2]

  private weak var center: AudioPlaybackCenter?
  private var commandTargets: [(MPRemoteCommand, Any)] = []
  private var publishedItem: AudioPlaybackItem?
  private var artwork: (url: URL, image: MPMediaItemArtwork?)?
  private var artworkTask: Task<Void, Never>?
  private let admission = AudioPlaybackCommandAdmission()
  #if os(iOS)
  private var cancellables: Set<AnyCancellable> = []
  #endif

  init(center: AudioPlaybackCenter) {
    self.center = center
    #if os(iOS)
    observeSystemEvents()
    refreshVisibility()
    #endif
  }

  func update(eligible: Bool) {
    admission.publish(eligible ? center?.remoteCommandIdentity : nil)
    guard let center, eligible, let item = center.item else {
      // The video viewers publish their own; only clear what came from here.
      guard publishedItem != nil else { return }
      publishedItem = nil
      artworkTask?.cancel()
      artwork = nil
      removeCommands()
      let info = MPNowPlayingInfoCenter.default()
      info.nowPlayingInfo = nil
      #if os(macOS)
      info.playbackState = .stopped
      #endif
      return
    }
    installCommandsIfNeeded()
    enableCommands(for: center.duration)
    publishedItem = item
    loadArtworkIfNeeded(center.display?.artworkURL)
    let display = center.display
    let advances = center.isPlaying && !center.isBuffering
    var info: [String: Any] = [
      MPMediaItemPropertyTitle: display?.title ?? (item.kind == .voice ? "Voice message" : "Audio"),
      MPMediaItemPropertyArtist: display?.parentTitle ?? display?.senderName ?? "Inline",
      MPNowPlayingInfoPropertyElapsedPlaybackTime: center.currentTime,
      MPNowPlayingInfoPropertyPlaybackRate: advances ? center.playbackRate : 0,
      MPNowPlayingInfoPropertyDefaultPlaybackRate: center.playbackRate,
      MPNowPlayingInfoPropertyMediaType: MPNowPlayingInfoMediaType.audio.rawValue,
      MPNowPlayingInfoPropertyIsLiveStream: false,
    ]
    if center.duration > 0 { info[MPMediaItemPropertyPlaybackDuration] = center.duration }
    if let image = artwork?.image { info[MPMediaItemPropertyArtwork] = image }
    let infoCenter = MPNowPlayingInfoCenter.default()
    infoCenter.nowPlayingInfo = info
    #if os(macOS)
    // macOS has no audio session to tell playing from paused.
    infoCenter.playbackState = center.isPlaying ? .playing : .paused
    #endif
  }

  /// Decodes the sender photo off the main actor, then republishes with it.
  private func loadArtworkIfNeeded(_ url: URL?) {
    guard artwork?.url != url else { return }
    artworkTask?.cancel()
    artwork = url.map { ($0, nil) }
    guard let url else { return }
    artworkTask = Task { [weak self] in
      let thumbnail = await Task.detached(priority: .utility) { Self.makeThumbnail(contentsOf: url) }.value
      guard !Task.isCancelled, let self, artwork?.url == url, let thumbnail else { return }
      let image = Self.makeArtwork(thumbnail)
      artwork?.image = image
      if publishedItem != nil { MPNowPlayingInfoCenter.default().nowPlayingInfo?[MPMediaItemPropertyArtwork] = image }
    }
  }

  private nonisolated static func makeThumbnail(contentsOf url: URL) -> CGImage? {
    guard let source = CGImageSourceCreateWithURL(url as CFURL, nil) else { return nil }
    return CGImageSourceCreateThumbnailAtIndex(source, 0, [
      kCGImageSourceCreateThumbnailFromImageAlways: true,
      kCGImageSourceCreateThumbnailWithTransform: true,
      kCGImageSourceThumbnailMaxPixelSize: 600,
    ] as CFDictionary)
  }

  /// Nonisolated so the system can call the artwork handler from its own queue.
  private nonisolated static func makeArtwork(_ thumbnail: CGImage) -> MPMediaItemArtwork {
    #if os(macOS)
    let image = NSImage(cgImage: thumbnail, size: .zero)
    #else
    let image = UIImage(cgImage: thumbnail)
    #endif
    return MPMediaItemArtwork(boundsSize: image.size) { _ in image }
  }

  // MARK: - Commands

  /// Only while audio is published: the command center is shared with the video viewers.
  private func installCommandsIfNeeded() {
    guard commandTargets.isEmpty else { return }
    let commands = MPRemoteCommandCenter.shared()
    register(commands.playCommand) { _ in .play }
    register(commands.pauseCommand) { _ in .pause }
    register(commands.togglePlayPauseCommand) { _ in .toggle }
    register(commands.stopCommand) { _ in .stop }
    register(commands.changePlaybackPositionCommand) { event in
      guard let event = event as? MPChangePlaybackPositionCommandEvent else { return nil }
      return .seek(event.positionTime)
    }
    let skipInterval = Self.skipInterval
    commands.skipForwardCommand.preferredIntervals = [NSNumber(value: skipInterval)]
    register(commands.skipForwardCommand) { event in
      .skip((event as? MPSkipIntervalCommandEvent)?.interval ?? skipInterval)
    }
    commands.skipBackwardCommand.preferredIntervals = [NSNumber(value: skipInterval)]
    register(commands.skipBackwardCommand) { event in
      .skip(-((event as? MPSkipIntervalCommandEvent)?.interval ?? skipInterval))
    }
    commands.changePlaybackRateCommand.supportedPlaybackRates = Self.playbackRates.map { NSNumber(value: $0) }
    register(commands.changePlaybackRateCommand) { event in
      guard let event = event as? MPChangePlaybackRateCommandEvent else { return nil }
      return .rate(event.playbackRate)
    }
    for command in Self.unsupportedCommands { command.isEnabled = false }
  }

  private func removeCommands() {
    for (command, target) in commandTargets {
      command.removeTarget(target)
      command.isEnabled = true
    }
    commandTargets = []
    for command in Self.unsupportedCommands { command.isEnabled = true }
  }

  private static var unsupportedCommands: [MPRemoteCommand] {
    let commands = MPRemoteCommandCenter.shared()
    return [
      commands.nextTrackCommand, commands.previousTrackCommand,
      commands.likeCommand, commands.dislikeCommand, commands.bookmarkCommand,
    ]
  }

  private func register(
    _ remote: MPRemoteCommand,
    _ command: @escaping @Sendable (MPRemoteCommandEvent) -> AudioPlaybackCenter.RemoteCommand?
  ) {
    guard let center else { return }
    let target = remote.addTarget(handler: Self.handler(center: center, admission: admission, makeCommand: command))
    commandTargets.append((remote, target))
  }

  /// Nonisolated because the system calls the handler from its own queue.
  private nonisolated static func handler(
    center: AudioPlaybackCenter,
    admission: AudioPlaybackCommandAdmission,
    makeCommand: @escaping @Sendable (MPRemoteCommandEvent) -> AudioPlaybackCenter.RemoteCommand?
  ) -> (MPRemoteCommandEvent) -> MPRemoteCommandHandlerStatus {
    { [weak center] event in
      guard let command = makeCommand(event) else { return .commandFailed }
      return admission.receive(unavailable: .noSuchContent) { identity in
        onPlaybackActor {
          guard let center else { return .noSuchContent }
          return center.handleRemoteCommand(command, expectedIdentity: identity) ? .success : .commandFailed
        }
      }
    }
  }

  private nonisolated static func onPlaybackActor(
    _ body: @Sendable @escaping @MainActor () -> MPRemoteCommandHandlerStatus
  ) -> MPRemoteCommandHandlerStatus {
    if Thread.isMainThread { return MainActor.assumeIsolated { body() } }
    return DispatchQueue.main.sync { MainActor.assumeIsolated { body() } }
  }

  private func enableCommands(for duration: TimeInterval) {
    let commands = MPRemoteCommandCenter.shared()
    commands.changePlaybackPositionCommand.isEnabled = duration > 0
    commands.skipForwardCommand.isEnabled = duration >= Self.skippableDuration
    commands.skipBackwardCommand.isEnabled = duration >= Self.skippableDuration
  }

  #if os(iOS)
  // MARK: - System events

  private func observeSystemEvents() {
    let notifications = NotificationCenter.default
    if #available(iOS 27.0, *) {
      notifications.publisher(for: AVAudioSession.didBecomeInactiveNotification)
        .sink { [weak self] event in
          guard let context = event.userInfo?[AVAudioSession.deactivationContextKey] as? AVAudioSession.DeactivationContext,
                context.source == .system else { return }
          Task { @MainActor [weak self] in self?.center?.interruptionBegan() }
        }.store(in: &cancellables)
      notifications.publisher(for: AVAudioSession.resumptionRecommendationNotification)
        .sink { [weak self] event in
          guard let context = event.userInfo?[AVAudioSession.resumptionContextKey] as? AVAudioSession.ResumptionContext else { return }
          let shouldResume = context.recommendation == .shouldResume
          Task { @MainActor [weak self] in
            self?.center?.interruptionEnded(
              shouldResume: shouldResume,
              outputAvailable: !AVAudioSession.sharedInstance().currentRoute.outputs.isEmpty
            )
          }
        }.store(in: &cancellables)
    } else {
      observeLegacyInterruptions()
    }
    notifications.publisher(for: AVAudioSession.routeChangeNotification)
      .sink { [weak self] event in
        let reason = event.userInfo?[AVAudioSessionRouteChangeReasonKey] as? UInt
        guard reason == AVAudioSession.RouteChangeReason.oldDeviceUnavailable.rawValue else { return }
        Task { @MainActor [weak self] in self?.center?.outputWasRemoved() }
      }.store(in: &cancellables)
    for name in [AVAudioSession.mediaServicesWereLostNotification, AVAudioSession.mediaServicesWereResetNotification] {
      notifications.publisher(for: name).sink { [weak self] _ in
        Task { @MainActor [weak self] in self?.center?.mediaServicesWereReset() }
      }.store(in: &cancellables)
    }
    for name in [UIApplication.didBecomeActiveNotification, UIApplication.didEnterBackgroundNotification,
                 UIScene.didActivateNotification, UIScene.didEnterBackgroundNotification] {
      notifications.publisher(for: name).sink { [weak self] _ in
        Task { @MainActor [weak self] in self?.refreshVisibility() }
      }.store(in: &cancellables)
    }
  }

  @available(iOS, introduced: 18.0, deprecated: 27.0)
  private func observeLegacyInterruptions() {
    let notifications = NotificationCenter.default
    notifications.publisher(for: AVAudioSession.interruptionNotification)
      .sink { [weak self] event in
        let type = (event.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt)
        let options = (event.userInfo?[AVAudioSessionInterruptionOptionKey] as? UInt) ?? 0
        Task { @MainActor [weak self] in
          guard let self, let type = type.flatMap(AVAudioSession.InterruptionType.init(rawValue:)) else { return }
          if type == .began { center?.interruptionBegan() }
          else {
            center?.interruptionEnded(
              shouldResume: AVAudioSession.InterruptionOptions(rawValue: options).contains(.shouldResume),
              outputAvailable: !AVAudioSession.sharedInstance().currentRoute.outputs.isEmpty
            )
          }
        }
      }.store(in: &cancellables)
  }

  private func refreshVisibility() {
    center?.setProgressVisible(UIApplication.shared.connectedScenes.contains { $0.activationState == .foregroundActive })
  }
  #endif
}
