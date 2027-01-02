import Foundation
import IOSurface
import QuartzCore

#if os(macOS)
import AppKit
public typealias StickerPlatformView = NSView
#else
import UIKit
public typealias StickerPlatformView = UIView
#endif

/// Shows a sticker: its still picture at once when there is one, then the sticker itself.
@MainActor
final class StickerLayer: CALayer {
  private var key: StickerPlaybackKey?

  override init() {
    super.init()
    contentsGravity = .resizeAspect
    minificationFilter = .trilinear
    actions = ["contents": NSNull(), "bounds": NSNull(), "position": NSNull(), "backgroundColor": NSNull()]
  }

  /// Core Animation's copies for animations: they show what this one shows and play nothing.
  override init(layer: Any) { super.init(layer: layer) }

  @available(*, unavailable)
  required init?(coder _: NSCoder) { fatalError() }

  /// Plays a sticker, or nothing. What was last shown stays until the new one has a picture.
  func play(_ asset: StickerAsset?, side: Int, isPlaying: Bool) {
    let wanted = asset.map { StickerPlaybackKey(id: $0.id, side: side) }
    guard wanted != key else { return }
    if let key { StickerPlayer.shared.detach(self, from: key) }
    key = wanted
    if let asset { StickerPlayer.shared.attach(self, to: asset, side: side, isPlaying: isPlaying) }
  }

  func setPlaying(_ isPlaying: Bool) {
    guard let key else { return }
    StickerPlayer.shared.setPlaying(isPlaying, for: self, key: key)
  }

  func show(_ surface: IOSurface) { contents = surface }
}

/// A view that shows one sticker and plays it while it can be seen.
@MainActor
public final class StickerView: StickerPlatformView {
  private var asset: StickerAsset?
  private var still: CGImage?
  private let stickerLayer = StickerLayer()

  /// Turned off for a sticker that should hold still, such as one in a list of packs.
  public var playsWhenVisible = true {
    didSet { if playsWhenVisible != oldValue { stickerLayer.setPlaying(isPlaying) } }
  }

  override public init(frame: CGRect) {
    super.init(frame: frame)
    #if os(macOS)
    wantsLayer = true
    layer?.addSublayer(stickerLayer)
    #else
    layer.addSublayer(stickerLayer)
    isUserInteractionEnabled = false
    #endif
  }

  @available(*, unavailable)
  required init?(coder _: NSCoder) { fatalError() }

  /// `still` is shown until the sticker's own first picture is drawn.
  public func show(_ asset: StickerAsset?, still: CGImage? = nil) {
    let isSame = asset?.id == self.asset?.id
    self.asset = asset
    self.still = still ?? (isSame ? self.still : nil)
    if !isSame || stickerLayer.contents == nil { stickerLayer.contents = self.still }
    if !isSame { apply() }
  }

  private var isPlaying: Bool {
    guard playsWhenVisible, let window, !isHiddenOrHasHiddenAncestor else { return false }
    #if os(macOS)
    return window.occlusionState.contains(.visible)
    #else
    return !window.isHidden
    #endif
  }

  private var scale: CGFloat {
    #if os(macOS)
    window?.backingScaleFactor ?? 2
    #else
    window == nil ? 0 : traitCollection.displayScale
    #endif
  }

  /// In steps, so views of nearly one size share a sticker's drawing.
  private var side: Int {
    let pixels = max(bounds.width, bounds.height) * scale
    return min(512, Int((pixels / 32).rounded(.up)) * 32)
  }

  private func apply() {
    // Outside a window nothing is loaded or drawn; the still is there for the first frame.
    let isAttached = window != nil && side > 0
    stickerLayer.play(isAttached ? asset : nil, side: side, isPlaying: isPlaying)
  }

  private func layoutSticker() {
    stickerLayer.frame = bounds
    stickerLayer.contentsScale = max(scale, 1)
    apply()
  }

  #if os(macOS)
  private var occlusion: (any NSObjectProtocol)?

  override public var isFlipped: Bool { true }
  override public func hitTest(_: NSPoint) -> NSView? { nil }

  override public func layout() {
    super.layout()
    layoutSticker()
  }

  override public func setFrameSize(_ size: NSSize) {
    super.setFrameSize(size)
    layoutSticker()
  }

  override public func viewDidMoveToWindow() {
    super.viewDidMoveToWindow()
    occlusion.map(NotificationCenter.default.removeObserver)
    occlusion = window.map { window in
      NotificationCenter.default.addObserver(
        forName: NSWindow.didChangeOcclusionStateNotification, object: window, queue: .main
      ) { [weak self] _ in
        MainActor.assumeIsolated { self?.updatePlaying() }
      }
    }
    layoutSticker()
  }

  override public func viewDidChangeBackingProperties() {
    super.viewDidChangeBackingProperties()
    layoutSticker()
  }

  override public func viewDidHide() {
    super.viewDidHide()
    updatePlaying()
  }

  override public func viewDidUnhide() {
    super.viewDidUnhide()
    updatePlaying()
  }

  #else
  private var isHiddenOrHasHiddenAncestor: Bool { isHidden }

  override public var isHidden: Bool { didSet { updatePlaying() } }

  override public func layoutSubviews() {
    super.layoutSubviews()
    layoutSticker()
  }

  override public func didMoveToWindow() {
    super.didMoveToWindow()
    layoutSticker()
  }
  #endif

  private func updatePlaying() { stickerLayer.setPlaying(isPlaying) }

  isolated deinit {
    stickerLayer.play(nil, side: 0, isPlaying: false)
    #if os(macOS)
    occlusion.map(NotificationCenter.default.removeObserver)
    #endif
  }
}
