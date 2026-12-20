import AVFoundation
import AVKit
import InlineKit
import Logger
import UIKit

/// A view backed by an `AVPlayerLayer`.
final class MediaGalleryPlayerView: UIView {
  override static var layerClass: AnyClass {
    AVPlayerLayer.self
  }

  var playerLayer: AVPlayerLayer {
    // swiftlint:disable:next force_cast
    layer as! AVPlayerLayer
  }

  override init(frame: CGRect) {
    super.init(frame: frame)
    playerLayer.videoGravity = .resizeAspect
    isUserInteractionEnabled = false
  }

  @available(*, unavailable)
  required init?(coder: NSCoder) {
    fatalError("init(coder:) has not been implemented")
  }
}

/// One video playing in the gallery or in Picture in Picture: its player, the view that shows it,
/// and the Picture in Picture controller on that view's layer. They move between the two as one
/// piece, so the video never restarts.
@MainActor
final class MediaGalleryVideo: NSObject {
  /// What the gallery needs to open again on this video.
  struct Origin {
    let actions: MediaGalleryViewController.Actions
    let sourceCornerRadius: CGFloat
    let sourceViewProvider: (MediaGalleryItem) -> UIView?
  }

  let item: MediaGalleryItem
  let player: MediaVideoPlayer
  let view: MediaGalleryPlayerView
  let origin: Origin
  /// The gallery showing this video; nil once it has let go of it.
  weak var gallery: MediaGalleryViewController?
  /// The scene the video was opened in, where Picture in Picture returns it.
  weak var scene: UIWindowScene?

  private let pictureInPicture: AVPictureInPictureController?
  private var possibleObservation: NSKeyValueObservation?
  private var hasReachedStart = false

  init(item: MediaGalleryItem, player: MediaVideoPlayer, origin: Origin) {
    self.item = item
    self.player = player
    self.origin = origin
    let view = MediaGalleryPlayerView()
    view.playerLayer.player = player.player
    self.view = view
    pictureInPicture = VideoPictureInPicture.isSupported
      ? AVPictureInPictureController(contentSource: .init(playerLayer: view.playerLayer))
      : nil
    super.init()
    guard let pictureInPicture else { return }
    pictureInPicture.delegate = self
    // The gallery's current video is all its screen is for, so leaving the app may carry it along.
    pictureInPicture.canStartPictureInPictureAutomaticallyFromInline = true
    possibleObservation = pictureInPicture.observe(\.isPictureInPicturePossible, options: [.new]) { [weak self] _, _ in
      Task { @MainActor [weak self] in self?.gallery?.pictureInPictureAvailabilityDidChange() }
    }
  }

  var key: MediaPlaybackKey? {
    Self.key(for: item)
  }

  static func key(for item: MediaGalleryItem) -> MediaPlaybackKey? {
    guard let video = item.video, let message = item.message else { return nil }
    return MediaPlaybackKey(video: video, in: message)
  }

  /// True once the layer has a frame worth showing. A video that continues draws its beginning
  /// before its first seek lands; the poster covers that.
  var showsPicture: Bool {
    if !player.isSeekPending { hasReachedStart = true }
    return hasReachedStart && view.playerLayer.isReadyForDisplay
  }

  var canStartPictureInPicture: Bool {
    pictureInPicture?.isPictureInPicturePossible == true
  }

  func startPictureInPicture() {
    pictureInPicture?.startPictureInPicture()
  }

  func stopPictureInPicture() {
    pictureInPicture?.stopPictureInPicture()
  }
}

extension MediaGalleryVideo: AVPictureInPictureControllerDelegate {
  nonisolated func pictureInPictureControllerWillStartPictureInPicture(_: AVPictureInPictureController) {
    MainActor.assumeIsolated { VideoPictureInPicture.shared.willStart(self) }
  }

  nonisolated func pictureInPictureControllerDidStartPictureInPicture(_: AVPictureInPictureController) {
    MainActor.assumeIsolated { VideoPictureInPicture.shared.didStart(self) }
  }

  nonisolated func pictureInPictureController(
    _: AVPictureInPictureController, failedToStartPictureInPictureWithError error: any Error
  ) {
    Log.shared.warning("Picture in Picture failed to start: \(error.localizedDescription)")
    MainActor.assumeIsolated { VideoPictureInPicture.shared.didEnd(self) }
  }

  nonisolated func pictureInPictureController(
    _: AVPictureInPictureController,
    restoreUserInterfaceForPictureInPictureStopWithCompletionHandler completionHandler: @escaping (Bool) -> Void
  ) {
    MainActor.assumeIsolated { VideoPictureInPicture.shared.restore(self, completion: completionHandler) }
  }

  nonisolated func pictureInPictureControllerDidStopPictureInPicture(_: AVPictureInPictureController) {
    MainActor.assumeIsolated { VideoPictureInPicture.shared.didEnd(self) }
  }
}

/// Answers the system's restore request once, whichever way the presentation goes.
@MainActor
private final class RestoreReply {
  private var completion: ((Bool) -> Void)?

  init(_ completion: @escaping (Bool) -> Void) {
    self.completion = completion
  }

  func send(_ restored: Bool) {
    completion?(restored)
    completion = nil
  }
}

/// Owns the video in Picture in Picture from the moment it starts until its window is gone. The
/// gallery that started it closes meanwhile, and AVFoundation holds the stream only weakly.
@MainActor
final class VideoPictureInPicture {
  static let shared = VideoPictureInPicture()

  static var isSupported: Bool {
    AVPictureInPictureController.isPictureInPictureSupported()
  }

  private var active: MediaGalleryVideo?
  /// Videos already stopped here whose window is still closing.
  private var closing: [MediaGalleryVideo] = []
  /// Chat videos wait while this one plays.
  private var inlinePause: InlineVideoPause?

  /// True when the video plays on here after its gallery lets go of it.
  func holds(_ video: MediaGalleryVideo) -> Bool {
    active === video
  }

  /// The moment this video is at in Picture in Picture, for a gallery that takes over from it.
  func currentTime(for key: MediaPlaybackKey) -> Double? {
    guard let active, active.key == key else { return nil }
    return active.player.currentTime
  }

  /// Stops the video and closes its window, for another video or a logout.
  func end() {
    guard let video = active else { return }
    active = nil
    inlinePause = nil
    closing.append(video)
    video.stopPictureInPicture()
    video.player.stop()
  }

  // MARK: - From the controller

  fileprivate func willStart(_ video: MediaGalleryVideo) {
    guard active !== video else { return }
    end()
    active = video
    video.player.keepsSessionWhilePaused = true
    inlinePause = InlineVideoPause(.viewer)
  }

  fileprivate func didStart(_ video: MediaGalleryVideo) {
    guard active === video else {
      // Ended while it was still opening, when the system can ignore a stop.
      video.stopPictureInPicture()
      return
    }
    video.gallery?.pictureInPictureDidStart()
  }

  /// It closed, or never opened. The video plays on only in a gallery that has it.
  fileprivate func didEnd(_ video: MediaGalleryVideo) {
    closing.removeAll { $0 === video }
    guard active === video else { return }
    active = nil
    inlinePause = nil
    if video.gallery == nil { video.player.stop() } else { video.player.keepsSessionWhilePaused = false }
  }

  /// Opens the gallery on the same, still playing video. `completion` runs exactly once.
  fileprivate func restore(_ video: MediaGalleryVideo, completion: @escaping (Bool) -> Void) {
    guard active === video, video.gallery == nil, let presenter = Self.presenter(in: video.scene) else {
      completion(false)
      return
    }
    let reply = RestoreReply(completion)
    let viewer = MediaGalleryViewController(restoring: video)
    presenter.present(viewer, animated: false) { reply.send(true) }
    // UIKit refuses quietly, such as while the presenter is in another transition.
    if viewer.presentingViewController == nil {
      video.gallery = nil
      reply.send(false)
    }
  }

  /// The controller on top of the window the video came from. The app may still be on its way to
  /// the foreground here, so the scene need not be active yet.
  private static func presenter(in scene: UIWindowScene?) -> UIViewController? {
    let scenes = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
    let scene = scene.flatMap { scenes.contains($0) ? $0 : nil }
      ?? scenes.first { $0.activationState == .foregroundActive }
      ?? scenes.first { $0.activationState == .foregroundInactive }
      ?? scenes.first
    guard let scene, let window = scene.windows.first(where: \.isKeyWindow)
      ?? scene.windows.first(where: { !$0.isHidden && $0.windowLevel == .normal })
    else { return nil }
    var top = window.rootViewController
    while let presented = top?.presentedViewController, !presented.isBeingDismissed {
      top = presented
    }
    // An alert closes on its own and would take the gallery with it.
    return top is UIAlertController ? nil : top
  }
}
