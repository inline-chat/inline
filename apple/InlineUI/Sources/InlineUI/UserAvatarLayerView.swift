#if os(iOS)
import InlineAvatarCore
import InlineKit
import Kingfisher
import SwiftUI
import UIKit

/// `UserAvatar` drawn with plain views: the same initials, gradient, border and cached photo,
/// without a hosting controller. For rows that create many avatars, such as reaction pills,
/// where a hosting controller per avatar costs more than the rest of the message.
///
/// Sized by its frame; it has no constraints.
@MainActor
public final class UserAvatarLayerView: UIView {
  private struct Signature: Equatable {
    let userId: Int64
    let seed: String
    let showsPersonSymbol: Bool
    let hasConfiguredPhoto: Bool
    let imageCacheKey: String?
    let photoTransparent: Bool?
    let size: CGFloat
  }

  /// The avatar: everything but the agent badge, which sits on its edge. A circle, unless the photo
  /// is transparent.
  private let contentView = UIView()
  private var badgeHost: UIHostingController<AnyView>?
  private var badgeMark: MessageViaPresentation.Mark?
  private let gradientLayer = CAGradientLayer()
  private let borderLayer = CAShapeLayer()
  private let initialsLabel = UILabel()
  private let symbolView = UIImageView()
  private let imageView = UIImageView()
  /// The photo's stripped thumbnail, blurred, under the image while a size loads.
  private let strippedView = InlineTinyThumbnailBackgroundView()
  private var signature: Signature?
  /// How the photo is drawn; a circle until it loads, unless the server said it is transparent.
  private var photoShape = AvatarPhotoShape.circle

  override public init(frame: CGRect) {
    super.init(frame: frame)
    isOpaque = false
    contentView.clipsToBounds = true
    contentView.isUserInteractionEnabled = false
    addSubview(contentView)
    gradientLayer.startPoint = CGPoint(x: 0.5, y: 0)
    gradientLayer.endPoint = CGPoint(x: 0.5, y: 1)
    contentView.layer.addSublayer(gradientLayer)
    borderLayer.fillColor = nil
    contentView.layer.addSublayer(borderLayer)
    initialsLabel.textAlignment = .center
    initialsLabel.adjustsFontSizeToFitWidth = false
    symbolView.contentMode = .center
    imageView.contentMode = .scaleAspectFill
    imageView.clipsToBounds = true
    strippedView.translatesAutoresizingMaskIntoConstraints = true
    for view in [initialsLabel, symbolView, strippedView, imageView] {
      view.isUserInteractionEnabled = false
      contentView.addSubview(view)
    }
  }

  @available(*, unavailable)
  required init?(coder: NSCoder) {
    fatalError("init(coder:) has not been implemented")
  }

  /// Shows `userInfo` the way `UserAvatar(userInfo:size:)` does; `viaMark` pins the agent badge to its
  /// corner when an agent sent the message for this user, as `MessageViaAvatar` draws it.
  /// The photo on screen, if it has loaded; nil while initials show.
  public var displayedImage: UIImage? { imageView.image }

  public func configure(with userInfo: UserInfo, size: CGFloat, viaMark: MessageViaPresentation.Mark? = nil) {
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
    let scale = traitCollection.displayScale > 0 ? traitCollection.displayScale : UITraitCollection.current.displayScale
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
      size: size
    )
    guard signature != self.signature else { return }
    self.signature = signature

    let style = InlineAvatarStyle.resolved(seed: presentation.seed)
    CATransaction.begin()
    CATransaction.setDisableActions(true)
    gradientLayer.colors = style.gradientStops.map { UIColor($0.color).cgColor }
    gradientLayer.locations = style.gradientStops.map { NSNumber(value: $0.location) }
    borderLayer.strokeColor = UIColor(style.borderColor).cgColor
    borderLayer.lineWidth = style.borderWidth
    CATransaction.commit()

    let foreground = UIColor(style.foregroundColor)
    initialsLabel.text = presentation.seed.first.map(String.init)?.uppercased()
    initialsLabel.font = .systemFont(ofSize: size * 0.55, weight: .regular)
    initialsLabel.textColor = foreground
    symbolView.image = UIImage(
      systemName: "person.fill",
      withConfiguration: UIImage.SymbolConfiguration(pointSize: size * 0.46, weight: .regular)
    )
    symbolView.tintColor = foreground

    imageView.kf.cancelDownloadTask()
    imageView.image = nil
    let strippedThumb = user.profilePhotoId == nil ? nil : user.profileStrippedThumb
    if let source {
      showInitials(false)
      imageView.isHidden = false
      // Nothing while a transparent photo loads: its thumbnail has a solid background, so the
      // placeholder would show a circle that the photo then replaces.
      if user.profilePhotoTransparent == true {
        setPhotoShape(.cutout)
        strippedView.setStrippedBytes(nil)
        imageView.backgroundColor = .clear
      } else {
        showPlaceholder(strippedThumb)
      }
      loadImage(
        source, signature: signature, size: size, scale: scale, transparent: user.profilePhotoTransparent,
        strippedThumb: strippedThumb, userId: user.id, identity: identity, localURL: localURL
      )
    } else if signature.hasConfiguredPhoto {
      showInitials(false)
      imageView.isHidden = false
      showPlaceholder(strippedThumb)
    } else {
      strippedView.setStrippedBytes(nil)
      setPhotoShape(.circle)
      showInitials(true)
      initialsLabel.isHidden = presentation.showsPersonSymbol
      symbolView.isHidden = !presentation.showsPersonSymbol
      imageView.isHidden = true
    }
    setNeedsLayout()
  }

  private func setBadge(_ mark: MessageViaPresentation.Mark?, size: CGFloat) {
    let shown = mark.flatMap { MessageViaAgentIcon.hasBadge($0) ? $0 : nil }
    guard shown != badgeMark || (shown != nil && badgeHost == nil) else { return }
    badgeMark = shown
    guard let shown else {
      badgeHost?.view.removeFromSuperview()
      badgeHost = nil
      contentView.layer.mask = nil
      return
    }
    let badge = AnyView(MessageViaBadge(mark: shown, size: MessageViaBadge.diameter(forAvatar: size)))
    if let badgeHost {
      badgeHost.rootView = badge
    } else {
      let host = UIHostingController(rootView: badge)
      // Near the screen's edges a safe area would push the badge off its corner.
      host.safeAreaRegions = []
      host.view.backgroundColor = .clear
      host.view.isUserInteractionEnabled = false
      addSubview(host.view)
      badgeHost = host
    }
    setNeedsLayout()
  }

  /// As in `UserAvatar`: the photo's blurred stripped thumbnail, else a gray circle, on the gradient.
  /// What a photo shows while it loads, and a transparent one if it fails to load.
  private func showPlaceholder(_ strippedThumb: Data?) {
    setPhotoShape(.circle)
    strippedView.setStrippedBytes(strippedThumb)
    imageView.backgroundColor = strippedThumb == nil ? UIColor.gray.withAlphaComponent(0.5) : .clear
  }

  private func showInitials(_ shows: Bool) {
    initialsLabel.isHidden = !shows
    symbolView.isHidden = !shows
    borderLayer.isHidden = !shows
  }

  /// A transparent photo shows whole, with no circle, gradient or blurred thumbnail around it.
  private func setPhotoShape(_ shape: AvatarPhotoShape) {
    photoShape = shape
    let isCircle = shape == .circle
    contentView.clipsToBounds = isCircle
    imageView.contentMode = isCircle ? .scaleAspectFill : .scaleAspectFit
    strippedView.isHidden = !isCircle
    CATransaction.begin()
    CATransaction.setDisableActions(true)
    gradientLayer.isHidden = !isCircle
    updateCornerRadius()
    CATransaction.commit()
  }

  private func updateCornerRadius() {
    contentView.layer.cornerRadius = photoShape == .circle ? min(bounds.width, bounds.height) / 2 : 0
  }

  private func loadImage(
    _ source: UserAvatarImageSource,
    signature: Signature,
    size: CGFloat,
    scale: CGFloat,
    transparent: Bool?,
    strippedThumb: Data?,
    userId: Int64,
    identity: String?,
    localURL: URL?
  ) {
    let side = max(size, 1)
    // Same processor, scale and key as `UserAvatar`'s KFImage, so both share cached images.
    imageView.kf.setImage(
      with: source.kingfisherSource,
      options: [
        .processor(DownsamplingImageProcessor(size: CGSize(width: side, height: side))),
        .scaleFactor(scale),
        .cacheOriginalImage,
        .loadDiskFileSynchronously,
        .retryStrategy(DelayRetryStrategy(maxRetryCount: 1, retryInterval: .seconds(1))),
      ]
    ) { [weak self] result in
      guard case let .success(value) = result else {
        // A transparent photo that fails to load shows what an opaque one does, not an empty space.
        if case let .failure(error) = result, !error.isTaskCancelled, !error.isNotCurrentTask, transparent == true {
          MainActor.assumeIsolated {
            guard let self, self.signature == signature else { return }
            self.showPlaceholder(strippedThumb)
          }
        }
        return
      }
      // Kingfisher calls back on the main queue.
      MainActor.assumeIsolated {
        self?.setPhotoShape(transparent.map { AvatarPhotoShape(transparent: $0) } ?? AvatarPhotoShape(value.image))
        self?.imageView.backgroundColor = nil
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
    if imageView.image != nil {
      imageView.backgroundColor = nil
    }
  }

  override public func layoutSubviews() {
    super.layoutSubviews()
    contentView.frame = bounds
    updateCornerRadius()
    CATransaction.begin()
    CATransaction.setDisableActions(true)
    if let badgeHost {
      // In the avatar's bottom-right corner, inside its square, cut out of the avatar,
      // as `MessageViaAvatar` draws it.
      let side = min(bounds.width, bounds.height)
      badgeHost.view.frame = MessageViaBadge.frame(inAvatar: side)
      let mask = contentView.layer.mask as? CAShapeLayer ?? CAShapeLayer()
      mask.fillRule = .evenOdd
      mask.frame = contentView.bounds
      mask.path = MessageViaBadge.avatarMaskPath(inAvatar: side)
      contentView.layer.mask = mask
    }
    gradientLayer.frame = bounds
    borderLayer.frame = bounds
    borderLayer.path = UIBezierPath(ovalIn: bounds).cgPath
    CATransaction.commit()
    initialsLabel.frame = bounds
    symbolView.frame = bounds
    strippedView.frame = bounds
    imageView.frame = bounds
  }
}

private extension UIColor {
  convenience init(_ color: InlineAvatarColor) {
    self.init(red: color.red, green: color.green, blue: color.blue, alpha: color.alpha)
  }
}
#endif
