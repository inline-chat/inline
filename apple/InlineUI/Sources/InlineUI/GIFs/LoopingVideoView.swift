import Accessibility
import AVFoundation
import Combine
import ImageIO
import InlineKit

#if os(macOS)
import AppKit

public typealias GifPlatformView = NSView
#else
import UIKit

public typealias GifPlatformView = UIView
#endif

/// The settings that ask for moving pictures to hold still.
@MainActor
final class PictureMotion: ObservableObject {
  static let shared = PictureMotion()

  @Published private(set) var isAllowed = PictureMotion.current
  private var observers: [AnyCancellable] = []

  private init() {
    var changes = [
      NotificationCenter.default.publisher(for: .NSProcessInfoPowerStateDidChange),
      NotificationCenter.default.publisher(for: AccessibilitySettings.animatedImagesEnabledDidChangeNotification),
    ]
    #if os(macOS)
    changes.append(NSWorkspace.shared.notificationCenter.publisher(
      for: NSWorkspace.accessibilityDisplayOptionsDidChangeNotification
    ))
    #else
    changes.append(NotificationCenter.default.publisher(for: UIAccessibility.reduceMotionStatusDidChangeNotification))
    #endif
    Publishers.MergeMany(changes).receive(on: DispatchQueue.main).sink { [weak self] _ in
      MainActor.assumeIsolated {
        guard let self, self.isAllowed != Self.current else { return }
        self.isAllowed = Self.current
      }
    }.store(in: &observers)
  }

  private static var current: Bool {
    #if os(macOS)
    let reducesMotion = NSWorkspace.shared.accessibilityDisplayShouldReduceMotion
    #else
    let reducesMotion = UIAccessibility.isReduceMotionEnabled
    #endif
    return !reducesMotion && !ProcessInfo.processInfo.isLowPowerModeEnabled && AccessibilitySettings.animatedImagesEnabled
  }
}

/// Still pictures of files on this device, small and in memory.
enum VideoStills {
  nonisolated(unsafe) private static let cache: NSCache<NSURL, CGImage> = {
    let cache = NSCache<NSURL, CGImage>()
    cache.totalCostLimit = 40_000_000
    return cache
  }()

  private static let side: CGFloat = 640

  static func cached(_ file: URL) -> CGImage? { cache.object(forKey: file as NSURL) }

  /// The picture itself, or a video's first one.
  @concurrent
  static func still(of file: URL) async -> CGImage? {
    if let known = cached(file) { return known }
    let image: CGImage?
    if file.pathExtension == "mp4" {
      let generator = AVAssetImageGenerator(asset: AVURLAsset(url: file))
      generator.appliesPreferredTrackTransform = true
      generator.maximumSize = CGSize(width: side, height: side)
      image = try? await generator.image(at: .zero).image
    } else {
      image = CGImageSourceCreateWithURL(file as CFURL, nil).flatMap {
        CGImageSourceCreateThumbnailAtIndex($0, 0, [
          kCGImageSourceCreateThumbnailFromImageAlways: true, kCGImageSourceCreateThumbnailWithTransform: true,
          kCGImageSourceThumbnailMaxPixelSize: side, kCGImageSourceShouldCacheImmediately: true,
        ] as CFDictionary)
      }
    }
    if let image { cache.setObject(image, forKey: file as NSURL, cost: image.bytesPerRow * image.height) }
    return image
  }
}

/// Loops a silent video while someone can see it, and lets go of its player while no one can.
@MainActor
public final class LoopingVideoView: GifPlatformView {
  /// Shown until the video draws, and while it holds still.
  public var still: CGImage? {
    didSet { withoutAnimation { stillLayer.contents = still } }
  }

  /// Off for views that are in a window but not on screen, such as cells kept for reuse.
  public var playsWhenVisible = true { didSet { if playsWhenVisible != oldValue { update() } } }

  public private(set) var file: URL?

  /// The file was here when it was shown and is gone now that the video should play again.
  var onFileGone: (() -> Void)?

  private let stillLayer = CALayer()
  private var player: InlineVideoPlayer?
  private var observers: [AnyCancellable] = []
  private var isInBackground = false

  override public init(frame: CGRect) {
    super.init(frame: frame)
    stillLayer.contentsGravity = .resizeAspectFill
    stillLayer.masksToBounds = true
    #if os(macOS)
    wantsLayer = true
    layer?.masksToBounds = true
    layer?.addSublayer(stillLayer)
    #else
    clipsToBounds = true
    isUserInteractionEnabled = false
    layer.addSublayer(stillLayer)
    #endif
    PictureMotion.shared.$isAllowed.dropFirst().receive(on: DispatchQueue.main)
      .sink { [weak self] _ in MainActor.assumeIsolated { self?.update() } }
      .store(in: &observers)
    #if os(iOS)
    // The system pauses players of an app that leaves the screen, and does not start them again.
    for (name, value) in [
      (UIApplication.didEnterBackgroundNotification, true), (UIApplication.willEnterForegroundNotification, false),
    ] {
      NotificationCenter.default.publisher(for: name).sink { [weak self] _ in
        MainActor.assumeIsolated {
          self?.isInBackground = value
          self?.update()
        }
      }.store(in: &observers)
    }
    #endif
  }

  @available(*, unavailable)
  required init?(coder _: NSCoder) { fatalError() }

  /// Without a still of its own, the video's first picture is made into one.
  public func show(_ file: URL?) {
    guard file != self.file else { return }
    self.file = file
    player = nil
    if let file, let known = VideoStills.cached(file) {
      still = known
    } else if let file, still == nil {
      Task { [weak self] in
        guard let image = await VideoStills.still(of: file), let self, self.file == file, still == nil else { return }
        still = image
      }
    }
    update()
  }

  private var isVisible: Bool {
    guard playsWhenVisible, !isInBackground, let window, bounds.width > 0 else { return false }
    #if os(macOS)
    return window.occlusionState.contains(.visible) && !isHiddenOrHasHiddenAncestor
    #else
    return !window.isHidden && !isHidden
    #endif
  }

  private func update() {
    guard let file, isVisible, PictureMotion.shared.isAllowed else {
      player = nil
      return
    }
    guard player == nil else { return }
    guard file.usedCacheFile != nil else {
      self.file = nil
      onFileGone?()
      return
    }
    let player = InlineVideoPlayer(looping: file)
    self.player = player
    player.layer.opacity = 0
    withoutAnimation {
      player.layer.frame = bounds
      #if os(macOS)
      layer?.addSublayer(player.layer)
      #else
      layer.addSublayer(player.layer)
      #endif
    }
    player.onFirstFrame = { [weak self, weak player] in
      self?.withoutAnimation { player?.layer.opacity = 1 }
    }
  }

  private func withoutAnimation(_ change: () -> Void) {
    CATransaction.begin()
    CATransaction.setDisableActions(true)
    change()
    CATransaction.commit()
  }

  private func place() {
    withoutAnimation {
      stillLayer.frame = bounds
      player?.layer.frame = bounds
    }
    update()
  }

  #if os(macOS)
  private var occlusion: AnyCancellable?

  override public func hitTest(_: NSPoint) -> NSView? { nil }

  override public func setFrameSize(_ size: NSSize) {
    super.setFrameSize(size)
    place()
  }

  override public func viewDidMoveToWindow() {
    super.viewDidMoveToWindow()
    occlusion = window.map { window in
      NotificationCenter.default.publisher(for: NSWindow.didChangeOcclusionStateNotification, object: window)
        .sink { [weak self] _ in MainActor.assumeIsolated { self?.update() } }
    }
    update()
  }

  override public func viewDidHide() {
    super.viewDidHide()
    update()
  }

  override public func viewDidUnhide() {
    super.viewDidUnhide()
    update()
  }
  #else
  override public var isHidden: Bool { didSet { if isHidden != oldValue { update() } } }

  override public func layoutSubviews() {
    super.layoutSubviews()
    place()
  }

  override public func didMoveToWindow() {
    super.didMoveToWindow()
    update()
  }
  #endif
}
