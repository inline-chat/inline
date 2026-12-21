#if os(macOS)
import AppKit
import InlineAvatarCore
import InlineKit
import Kingfisher

/// `UserAvatar` drawn with plain layers: the same initials, gradient, border and cached photo, without
/// a hosting view. A hosting view inside a scrolling message list re-runs SwiftUI's graph every frame it
/// moves (its window transform and safe area change), and the window's drag-margin pass walks its
/// content; layers do neither. The macOS counterpart of the iOS `UserAvatarLayerView`.
///
/// Sized by its frame; it has no constraints.
@MainActor
public final class UserAvatarLayerView: NSView {
  private struct Signature: Equatable {
    let userId: Int64
    let seed: String
    let showsPersonSymbol: Bool
    let hasConfiguredPhoto: Bool
    let imageCacheKey: String?
    let photoTransparent: Bool?
    let size: CGFloat
    let scale: CGFloat
  }

  /// The avatar: everything but the agent badge, which sits on its edge. A circle, unless the photo
  /// is transparent.
  private let contentLayer = CALayer()
  private let gradientLayer = CAGradientLayer()
  private let borderLayer = CAShapeLayer()
  private let initialsLayer = CATextLayer()
  private let symbolLayer = CALayer()
  private let imageLayer = CALayer()
  private var badgeView: MessageViaBadgeView?
  private var signature: Signature?
  private var configuration: (userInfo: UserInfo, size: CGFloat, viaMark: MessageViaPresentation.Mark?)?
  private var imageTask: DownloadTask?
  private var strippedTask: Task<Void, Never>?
  /// The photo replaced the blurred thumbnail, so a late thumbnail render must not cover it.
  private var hasLoadedPhoto = false
  /// How the photo is drawn; a circle until it loads, unless the server said it is transparent.
  private var photoShape = AvatarPhotoShape.circle
  private var initialsFont: NSFont = .systemFont(ofSize: 17)

  override public var isFlipped: Bool { true }

  override public init(frame: NSRect) {
    super.init(frame: frame)
    wantsLayer = true
    layerContentsRedrawPolicy = .never
    let layers: [CALayer] = [contentLayer, gradientLayer, borderLayer, initialsLayer, symbolLayer, imageLayer]
    for layer in layers {
      layer.actions = ["contents": NSNull(), "bounds": NSNull(), "position": NSNull(), "hidden": NSNull()]
    }
    contentLayer.masksToBounds = true
    layer?.addSublayer(contentLayer)
    gradientLayer.startPoint = CGPoint(x: 0.5, y: 0)
    gradientLayer.endPoint = CGPoint(x: 0.5, y: 1)
    contentLayer.addSublayer(gradientLayer)
    borderLayer.fillColor = nil
    contentLayer.addSublayer(borderLayer)
    initialsLayer.alignmentMode = .center
    contentLayer.addSublayer(initialsLayer)
    symbolLayer.contentsGravity = .center
    contentLayer.addSublayer(symbolLayer)
    imageLayer.contentsGravity = .resizeAspectFill
    imageLayer.masksToBounds = true
    contentLayer.addSublayer(imageLayer)
  }

  @available(*, unavailable)
  required init?(coder: NSCoder) {
    fatalError("init(coder:) has not been implemented")
  }

  /// Shows `userInfo` the way `UserAvatar(userInfo:size:)` does; `viaMark` pins the agent badge to its
  /// corner when an agent sent the message for this user, as `MessageViaAvatar` draws it.
  public func configure(with userInfo: UserInfo, size: CGFloat, viaMark: MessageViaPresentation.Mark? = nil) {
    configuration = (userInfo, size, viaMark)
    setBadge(viaMark, size: size)
    let user = userInfo.user
    let presentation = InlineAvatarPresentation.user(identity: .init(
      firstName: user.firstName,
      lastName: user.lastName,
      displayName: nil,
      email: user.email,
      username: user.username,
      stableIdentifier: "user:\(user.id)"
    ))
    let remoteURL = user.getRemoteURL()
    let localURL = user.getLocalURL().flatMap { url in
      !url.isFileURL || FileManager.default.fileExists(atPath: url.path) ? url : nil
    }
    let identity = userInfo.stableAvatarIdentity
    let scale = displayScale
    let source = UserAvatarImageSource(
      userID: user.id,
      photoID: user.profilePhotoId,
      identity: identity,
      remoteURL: remoteURL,
      localURL: localURL,
      scale: scale,
      pointSize: size
    )
    let signature = Signature(
      userId: user.id,
      seed: presentation.seed,
      showsPersonSymbol: presentation.showsPersonSymbol,
      hasConfiguredPhoto: identity != nil || user.profilePhotoId != nil || remoteURL != nil || localURL != nil,
      imageCacheKey: source?.cacheKey,
      photoTransparent: user.profilePhotoTransparent,
      size: size,
      scale: scale
    )
    guard signature != self.signature else { return }
    self.signature = signature

    let style = InlineAvatarStyle.resolved(seed: presentation.seed)
    let foreground = NSColor(style.foregroundColor)
    CATransaction.begin()
    CATransaction.setDisableActions(true)
    for layer in [contentLayer, gradientLayer, borderLayer, initialsLayer, symbolLayer, imageLayer] {
      layer.contentsScale = scale
    }
    gradientLayer.colors = style.gradientStops.map { NSColor($0.color).cgColor }
    gradientLayer.locations = style.gradientStops.map { NSNumber(value: $0.location) }
    borderLayer.strokeColor = NSColor(style.borderColor).cgColor
    borderLayer.lineWidth = style.borderWidth
    initialsFont = .systemFont(ofSize: size * 0.55, weight: .regular)
    initialsLayer.string = NSAttributedString(
      string: presentation.seed.first.map(String.init)?.uppercased() ?? "",
      attributes: [.font: initialsFont, .foregroundColor: foreground]
    )
    symbolLayer.contents = Self.symbolImage(size: size, color: foreground, scale: scale)

    imageTask?.cancel()
    imageTask = nil
    strippedTask?.cancel()
    strippedTask = nil
    imageLayer.contents = nil
    let strippedThumb = user.profilePhotoId == nil ? nil : user.profileStrippedThumb
    if let source {
      showInitials(false)
      imageLayer.isHidden = false
      // Nothing while a transparent photo loads: its thumbnail has a solid background, so the
      // placeholder would show a circle that the photo then replaces.
      if user.profilePhotoTransparent == true {
        setPhotoShape(.cutout)
        imageLayer.backgroundColor = nil
      } else {
        showPlaceholder(strippedThumb, signature: signature)
      }
      loadImage(
        source, signature: signature, strippedThumb: strippedThumb,
        userId: user.id, identity: identity, localURL: localURL
      )
    } else if signature.hasConfiguredPhoto {
      showInitials(false)
      imageLayer.isHidden = false
      showPlaceholder(nil, signature: signature)
    } else {
      setPhotoShape(.circle)
      showInitials(true)
      initialsLayer.isHidden = presentation.showsPersonSymbol
      symbolLayer.isHidden = !presentation.showsPersonSymbol
      imageLayer.isHidden = true
    }
    CATransaction.commit()
    needsLayout = true
  }

  private var displayScale: CGFloat {
    window?.backingScaleFactor ?? NSScreen.main?.backingScaleFactor ?? 2
  }

  override public func viewDidChangeBackingProperties() {
    super.viewDidChangeBackingProperties()
    redrawForScreenScale()
  }

  /// A row configured off-window drew at the main screen's scale; AppKit reports another one through
  /// `viewDidChangeBackingProperties`, and joining the window checks again in case it doesn't.
  override public func viewDidMoveToWindow() {
    super.viewDidMoveToWindow()
    if window != nil { redrawForScreenScale() }
  }

  /// Photos and the badge are drawn per scale; redraw at the screen's.
  private func redrawForScreenScale() {
    guard let configuration, signature?.scale != displayScale else { return }
    configure(with: configuration.userInfo, size: configuration.size, viaMark: configuration.viaMark)
  }

  private func setBadge(_ mark: MessageViaPresentation.Mark?, size: CGFloat) {
    let shown = mark.flatMap { MessageViaAgentIcon.hasBadge($0) ? $0 : nil }
    guard let shown else {
      badgeView?.removeFromSuperview()
      badgeView = nil
      contentLayer.mask = nil
      return
    }
    let badge = badgeView ?? MessageViaBadgeView()
    if badgeView == nil {
      badgeView = badge
      addSubview(badge)
      needsLayout = true
    }
    badge.configure(mark: shown, size: MessageViaBadge.diameter(forAvatar: size), scale: displayScale)
  }

  /// As in `UserAvatar`: a gray circle on the gradient, under the photo's blurred stripped thumbnail
  /// when it has one. What a photo shows while it loads, and a transparent one if it fails to load.
  private func showPlaceholder(_ strippedThumb: Data?, signature: Signature) {
    setPhotoShape(.circle)
    imageLayer.backgroundColor = NSColor.gray.withAlphaComponent(0.5).cgColor
    if let strippedThumb { showStripped(strippedThumb, signature: signature) }
  }

  private func showInitials(_ shows: Bool) {
    initialsLayer.isHidden = !shows
    symbolLayer.isHidden = !shows
    borderLayer.isHidden = !shows
  }

  /// A transparent photo shows whole, with no circle or gradient around it.
  private func setPhotoShape(_ shape: AvatarPhotoShape) {
    photoShape = shape
    let isCircle = shape == .circle
    contentLayer.masksToBounds = isCircle
    gradientLayer.isHidden = !isCircle
    imageLayer.contentsGravity = isCircle ? .resizeAspectFill : .resizeAspect
    updateCornerRadius()
  }

  private func updateCornerRadius() {
    contentLayer.cornerRadius = photoShape == .circle ? min(bounds.width, bounds.height) / 2 : 0
  }

  /// Shows the blurred thumbnail now if it is rendered, else once it renders, unless the photo
  /// loaded first.
  private func showStripped(_ bytes: Data, signature: Signature) {
    if let image = InlineTinyThumbnailImages.cached(bytes) {
      imageLayer.contents = image
      return
    }
    strippedTask = Task { [weak self] in
      guard let image = await InlineTinyThumbnailImages.render(bytes), !Task.isCancelled else { return }
      guard let self, self.signature == signature, !self.hasLoadedPhoto else { return }
      CATransaction.begin()
      CATransaction.setDisableActions(true)
      self.imageLayer.contents = image
      CATransaction.commit()
    }
  }

  private func loadImage(
    _ source: UserAvatarImageSource,
    signature: Signature,
    strippedThumb: Data?,
    userId: Int64,
    identity: String?,
    localURL: URL?
  ) {
    let side = max(signature.size, 1)
    // Same processor, scale and key as `UserAvatar`'s KFImage, so both share cached images.
    hasLoadedPhoto = false
    imageTask = KingfisherManager.shared.retrieveImage(
      with: source.kingfisherSource,
      options: [
        .processor(DownsamplingImageProcessor(size: CGSize(width: side, height: side))),
        .scaleFactor(signature.scale),
        .cacheOriginalImage,
        .loadDiskFileSynchronously,
        .retryStrategy(DelayRetryStrategy(maxRetryCount: 1, retryInterval: .seconds(1))),
      ]
    ) { [weak self] result in
      guard case let .success(value) = result else {
        // A transparent photo that fails to load shows what an opaque one does, not an empty space.
        if case let .failure(error) = result, !error.isTaskCancelled, !error.isNotCurrentTask,
           signature.photoTransparent == true {
          MainActor.assumeIsolated {
            guard let self, self.signature == signature else { return }
            CATransaction.begin()
            CATransaction.setDisableActions(true)
            self.showPlaceholder(strippedThumb, signature: signature)
            CATransaction.commit()
          }
        }
        return
      }
      // Kingfisher calls back on the main queue.
      MainActor.assumeIsolated {
        guard let self, self.signature == signature else { return }
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        self.hasLoadedPhoto = true
        self.strippedTask?.cancel()
        let photo = value.image.cgImage(forProposedRect: nil, context: nil, hints: nil)
        self.imageLayer.contents = photo
        self.imageLayer.backgroundColor = nil
        self.setPhotoShape(
          signature.photoTransparent.map { AvatarPhotoShape(transparent: $0) }
            ?? photo.map { AvatarPhotoShape($0) } ?? .circle
        )
        CATransaction.commit()
        if case let .peerPhoto(_, photoID, _) = source.origin {
          UserAvatarMirror.shared.mirrorPeerPhoto(userId: userId, photoID: photoID, localURL: localURL)
          return
        }
        guard let sourceURL = source.url, !sourceURL.isFileURL,
              localURL?.lastPathComponent.hasPrefix(User.remoteProfilePhotoCacheFilePrefix) != true
        else { return }
        UserAvatarMirror.shared.mirror(userId: userId, sourceURL: sourceURL, expectedAvatarIdentity: identity) {
          try await source.originalImageData()
        }
      }
    }
  }

  private static var symbolImages: [String: CGImage] = [:]

  /// `person.fill` at the initials' symbol size, tinted with the foreground color.
  private static func symbolImage(size: CGFloat, color: NSColor, scale: CGFloat) -> CGImage? {
    let key = "\(size)|\(scale)|\(color.description)"
    if let image = symbolImages[key] { return image }
    let configuration = NSImage.SymbolConfiguration(pointSize: size * 0.46, weight: .regular)
      .applying(.init(paletteColors: [color]))
    guard let symbol = NSImage(systemSymbolName: "person.fill", accessibilityDescription: nil)?
      .withSymbolConfiguration(configuration)
    else { return nil }
    var rect = NSRect(origin: .zero, size: symbol.size)
    let hints: [NSImageRep.HintKey: Any] = [.ctm: NSAffineTransform(transform: .init(scale: scale))]
    let image = symbol.cgImage(forProposedRect: &rect, context: nil, hints: hints)
    symbolImages[key] = image
    return image
  }

  override public func layout() {
    super.layout()
    CATransaction.begin()
    CATransaction.setDisableActions(true)
    contentLayer.frame = bounds
    updateCornerRadius()
    gradientLayer.frame = bounds
    borderLayer.frame = bounds
    borderLayer.path = CGPath(ellipseIn: bounds, transform: nil)
    // Centered on its line box, as SwiftUI centers `Text`.
    let lineHeight = ceil(initialsFont.ascender - initialsFont.descender)
    initialsLayer.frame = CGRect(
      x: 0,
      y: ((bounds.height - lineHeight) / 2).rounded(),
      width: bounds.width,
      height: lineHeight
    )
    symbolLayer.frame = bounds
    imageLayer.frame = bounds
    if let badgeView {
      // In the avatar's bottom-right corner, inside its square, cut out of the avatar,
      // as `MessageViaAvatar` draws it. This view is flipped, so the frame is top-left origin.
      let side = min(bounds.width, bounds.height)
      badgeView.frame = MessageViaBadge.frame(inAvatar: side)
      let mask = contentLayer.mask as? CAShapeLayer ?? CAShapeLayer()
      mask.actions = ["path": NSNull(), "bounds": NSNull(), "position": NSNull()]
      mask.fillRule = .evenOdd
      mask.frame = contentLayer.bounds
      var path = MessageViaBadge.avatarMaskPath(inAvatar: side)
      if !contentLayer.contentsAreFlipped() {
        // Bottom-left origin layer geometry: mirror the top-left path vertically.
        var flip = CGAffineTransform(translationX: 0, y: side).scaledBy(x: 1, y: -1)
        path = path.copy(using: &flip) ?? path
      }
      mask.path = path
      contentLayer.mask = mask
    }
    CATransaction.commit()
  }
}

private extension NSColor {
  convenience init(_ color: InlineAvatarColor) {
    self.init(srgbRed: color.red, green: color.green, blue: color.blue, alpha: color.alpha)
  }
}
#endif
