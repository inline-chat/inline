import Accessibility
import AVFoundation
import Combine
import Foundation
#if os(iOS)
import UIKit
#else
import AppKit
#endif

/// A chat row's video, as the chooser below sees it.
public struct InlineVideoItem {
  public let video: VideoInfo
  public let message: Message

  /// Nil for a video that never plays by itself: one still being sent, or a silent animation,
  /// which the rows loop on their own.
  public init?(video: VideoInfo, message: Message) {
    guard message.messageId > 0, message.status != .sending, message.status != .failed,
          !video.video.isAnimated, video.video.videoId > 0
    else { return nil }
    self.video = video
    self.message = message
  }

  public var key: MediaPlaybackKey? { MediaPlaybackKey(video: video, in: message) }
}

/// How much of a row's video is on screen.
public struct InlineVideoVisibility: Equatable, Sendable {
  /// The share of the picture inside the list's visible area, from 0 to 1.
  public let fraction: Double
  /// The distance between the picture's middle and the middle of the visible area, in points.
  public let distanceFromCenter: Double

  public init(fraction: Double, distanceFromCenter: Double) {
    self.fraction = fraction
    self.distanceFromCenter = distanceFromCenter
  }

  public init(picture: CGRect, viewport: CGRect) {
    let area = picture.width * picture.height
    let shown = picture.intersection(viewport)
    fraction = area > 0 && !shown.isNull ? Double(shown.width * shown.height / area) : 0
    distanceFromCenter = Double(abs(picture.midY - viewport.midY))
  }
}

/// A message view that can show a playing video.
@MainActor
public protocol InlineVideoHost: AnyObject {
  var inlineVideoItem: InlineVideoItem? { get }
  /// Nil while the view cannot be seen: off screen, or in a window the user is not using.
  func inlineVideoVisibility() -> InlineVideoVisibility?
  /// Add the player's layer, hidden until its first frame.
  func inlineVideoDidStart(_ player: InlineVideoPlayer)
  /// The player is gone; show the thumbnail again.
  func inlineVideoDidStop()
}

/// Picks the one chat video that plays, silently, while the user looks at it.
///
/// A video plays when it is on this device or small enough to download by itself, mostly on
/// screen, and nothing else is playing. Views register themselves and ask for an update when
/// their list scrolls; the choice is made once scrolling settles.
@MainActor
public final class InlineVideoPlayback {
  public static let shared = InlineVideoPlayback()

  public enum Pause: Hashable, Sendable {
    /// A video viewer is open, or a video is in Picture in Picture.
    case viewer
    /// Something covers the chat, such as a recording in progress.
    case covered
  }

  private final class WeakHost {
    weak var host: (any InlineVideoHost)?
    init(_ host: any InlineVideoHost) { self.host = host }
  }

  private var hosts: [ObjectIdentifier: WeakHost] = [:]
  private var current: (host: ObjectIdentifier, key: MediaPlaybackKey, player: InlineVideoPlayer)?
  /// Videos that played to their end or failed; they wait until they have been off screen.
  private var done: [ObjectIdentifier: MediaPlaybackKey] = [:]
  /// Videos too large to play by themselves. A view that registers again may have its file by now.
  private var unavailable: [ObjectIdentifier: MediaPlaybackKey] = [:]
  /// Where a video was when it scrolled away, for this launch only.
  private var lastTimes: [MediaPlaybackKey: Double] = [:]
  private var pauses: [Pause: Int] = [:]
  private var update: Task<Void, Never>?
  private var observers: [NSObjectProtocol] = []
  private var positionCancellable: AnyCancellable?
  private let settleDelay: Duration
  private let isAllowed: @MainActor () -> Bool
  private let makeSource: @MainActor (InlineVideoItem) -> InlineVideoSource?
  private let savedTime: @MainActor (MediaPlaybackKey) -> Double?

  init(
    settleDelay: Duration = .milliseconds(200),
    isAllowed: @escaping @MainActor () -> Bool = { InlineVideoPlayback.systemAllowsAutoplay },
    makeSource: @escaping @MainActor (InlineVideoItem) -> InlineVideoSource? = InlineVideoPlayback.source(for:),
    savedTime: @escaping @MainActor (MediaPlaybackKey) -> Double? = {
      MediaPlaybackPositionStore.shared.position(for: $0)?.time
    },
    savedTimeChanges: AnyPublisher<MediaPlaybackKey, Never>? = nil
  ) {
    self.settleDelay = settleDelay
    self.isAllowed = isAllowed
    self.makeSource = makeSource
    self.savedTime = savedTime
    // Only viewers save. Watching a video there makes where the chat had it out of date.
    positionCancellable = (savedTimeChanges ?? MediaPlaybackPositionStore.shared.changes.eraseToAnyPublisher())
      .sink { [weak self] key in MainActor.assumeIsolated { self?.lastTimes[key] = nil } }
    observeSystem()
  }

  isolated deinit {
    observers.forEach { NotificationCenter.default.removeObserver($0) }
  }

  // MARK: - Views

  /// Call when the view enters a window, shows another message, or its video finished downloading.
  public func register(_ host: any InlineVideoHost) {
    let id = ObjectIdentifier(host)
    hosts[id] = WeakHost(host)
    if let current, current.host == id, host.inlineVideoItem?.key != current.key { stopCurrent() }
    if let key = done[id], host.inlineVideoItem?.key != key { done[id] = nil }
    unavailable[id] = nil
    setNeedsUpdate()
  }

  /// Call when the view leaves its window or is about to be reused. Its video stops now.
  public func unregister(_ host: any InlineVideoHost) {
    let id = ObjectIdentifier(host)
    if current?.host == id { stopCurrent() }
    hosts[id] = nil
    done[id] = nil
    unavailable[id] = nil
    setNeedsUpdate()
  }

  /// Call when the user cancels this view's download. Playing the video by itself would start
  /// another one, so it waits until it has been off screen.
  public func skip(_ host: any InlineVideoHost) {
    let id = ObjectIdentifier(host)
    done[id] = host.inlineVideoItem?.key
    if current?.host == id { stopCurrent() }
    setNeedsUpdate()
  }

  /// Call when a list scrolls or its layout changes. Cheap: one check runs until the videos hold
  /// still, however often this is called, so other rows changing all the time cannot put it off.
  public func setNeedsUpdate() {
    guard update == nil, !hosts.isEmpty || current != nil else { return }
    update = Task { [weak self, settleDelay] in
      var places = self?.places()
      while true {
        try? await Task.sleep(for: settleDelay)
        guard !Task.isCancelled, let self else { return }
        let now = self.places()
        if now == places { break }
        places = now
        stopCurrentIfHidden(now)
      }
      self?.updateNow()
    }
  }

  private func places() -> [ObjectIdentifier: InlineVideoVisibility] {
    hosts.compactMapValues { $0.host?.inlineVideoVisibility() }
  }

  private func stopCurrentIfHidden(_ places: [ObjectIdentifier: InlineVideoVisibility]) {
    guard let current, places[current.host].map({ $0.fraction < Self.keepFraction }) ?? true else { return }
    stopCurrent()
  }

  // MARK: - Viewers

  /// The moment this video is at in the chat, for a viewer that takes over from it.
  public func currentTime(for key: MediaPlaybackKey) -> Double? {
    guard let current, current.key == key, current.player.hasFirstFrame else { return nil }
    return current.player.currentTime
  }

  /// Stops chat videos until the matching `resume`. Pauses nest.
  public func pause(_ reason: Pause) {
    pauses[reason, default: 0] += 1
    // The viewer decides where the video continues from here.
    if reason == .viewer, let key = current?.key { stopCurrent(); lastTimes[key] = nil }
    updateNow()
  }

  public func resume(_ reason: Pause) {
    guard let count = pauses[reason] else { return }
    pauses[reason] = count > 1 ? count - 1 : nil
    setNeedsUpdate()
  }

  // MARK: - Choosing

  /// A video starts once this much of it shows, and keeps playing until less than that shows.
  static let startFraction = 0.6
  static let keepFraction = 0.4

  /// The playing video stays while enough of it shows; otherwise the one nearest the middle.
  static func choose<ID: Hashable>(_ candidates: [(id: ID, visibility: InlineVideoVisibility)], current: ID?) -> ID? {
    if let current, let playing = candidates.first(where: { $0.id == current }), playing.visibility.fraction >= keepFraction {
      return current
    }
    return candidates.filter { $0.visibility.fraction >= startFraction }
      .min { $0.visibility.distanceFromCenter < $1.visibility.distanceFromCenter }?.id
  }

  func updateNow() {
    update?.cancel()
    update = nil
    hosts = hosts.filter { $0.value.host != nil }
    guard pauses.isEmpty, isAllowed() else { stopCurrent(); return }
    var candidates: [(id: ObjectIdentifier, visibility: InlineVideoVisibility)] = []
    for (id, entry) in hosts {
      guard let host = entry.host, let key = host.inlineVideoItem?.key,
            let visibility = host.inlineVideoVisibility(), visibility.fraction > 0
      else {
        done[id] = nil
        unavailable[id] = nil
        continue
      }
      if done[id] == key || unavailable[id] == key { continue }
      candidates.append((id, visibility))
    }
    let chosen = Self.choose(candidates, current: current?.host)
    guard chosen != current?.host else { return }
    stopCurrent()
    guard let chosen, let host = hosts[chosen]?.host, let item = host.inlineVideoItem, let key = item.key else { return }
    guard let source = makeSource(item) else {
      // Let the next best one have its turn.
      unavailable[chosen] = key
      if candidates.count > 1 { updateNow() }
      return
    }
    start(source, item: item, key: key, host: host)
  }

  private func start(_ source: InlineVideoSource, item: InlineVideoItem, key: MediaPlaybackKey, host: any InlineVideoHost) {
    let id = ObjectIdentifier(host)
    let seconds = Double(item.video.video.duration ?? 0)
    let player = InlineVideoPlayer(
      source: source, startTime: lastTimes[key] ?? savedTime(key) ?? 0,
      loops: seconds > 0 && seconds <= MediaVideoPlayer.loopingDuration
    )
    current = (id, key, player)
    let finish: () -> Void = { [weak self, weak player] in
      guard let self, let player, current?.player === player else { return }
      done[id] = key
      stopCurrent()
      lastTimes[key] = nil
      setNeedsUpdate()
    }
    player.onEnd = finish
    player.onFailure = finish
    host.inlineVideoDidStart(player)
  }

  private func stopCurrent() {
    guard let (id, key, player) = current else { return }
    current = nil
    lastTimes[key] = player.hasFirstFrame ? player.currentTime : lastTimes[key]
    player.stop()
    hosts[id]?.host?.inlineVideoDidStop()
  }

  /// Local files play as they are; a video small enough to download by itself plays while it does.
  static func source(for item: InlineVideoItem) -> InlineVideoSource? {
    if let path = item.video.video.localPath {
      let file = FileCache.getUrl(for: .videos, localPath: path)
      if FileManager.default.fileExists(atPath: file.path) { return InlineVideoSource(url: file) }
    }
    guard AutoDownloadPolicy.shouldDownload(kind: .media, sizeBytes: item.video.video.size.map(Int64.init)),
          let stream = FileDownloader.shared.videoStream(video: item.video, for: item.message, priority: .visible)
    else { return nil }
    return InlineVideoSource(url: stream.asset.url, stream: stream)
  }

  // MARK: - System

  /// Set by a debug harness that runs in the background: macOS plays videos there as if it had focus.
  public static var isBackgroundHarness = false

  /// The system's own autoplay settings, Low Power Mode, and whether the app is in use.
  static var systemAllowsAutoplay: Bool {
    guard !ProcessInfo.processInfo.isLowPowerModeEnabled else { return false }
    #if os(iOS)
    return UIAccessibility.isVideoAutoplayEnabled && UIApplication.shared.applicationState == .active
    #else
    return AccessibilitySettings.animatedImagesEnabled && (NSApplication.shared.isActive || isBackgroundHarness)
    #endif
  }

  private func observeSystem() {
    var names: [Notification.Name] = [.NSProcessInfoPowerStateDidChange]
    #if os(iOS)
    names += [
      UIApplication.didBecomeActiveNotification, UIApplication.willResignActiveNotification,
      UIAccessibility.videoAutoplayStatusDidChangeNotification,
    ]
    #else
    names += [
      NSApplication.didBecomeActiveNotification, NSApplication.didResignActiveNotification,
      NSWindow.didBecomeKeyNotification, NSWindow.didResignKeyNotification,
      NSWindow.didChangeOcclusionStateNotification, AccessibilitySettings.animatedImagesEnabledDidChangeNotification,
    ]
    #endif
    observers = names.map { name in
      NotificationCenter.default.addObserver(forName: name, object: nil, queue: .main) { [weak self] _ in
        MainActor.assumeIsolated {
          guard let self else { return }
          if !self.isAllowed() { self.stopCurrent() }
          self.setNeedsUpdate()
        }
      }
    }
  }
}
