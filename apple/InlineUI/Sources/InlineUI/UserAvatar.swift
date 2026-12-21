import Auth
import Foundation
import InlineAvatarCore
import InlineKit
import Kingfisher
import Logger
import SwiftUI

public struct UserAvatar: View, Equatable {
  public nonisolated static func == (lhs: UserAvatar, rhs: UserAvatar) -> Bool {
    lhs.userId == rhs.userId
      && lhs.firstName == rhs.firstName && lhs.lastName == rhs.lastName && lhs.email == rhs.email
      && lhs.username == rhs.username && lhs.size == rhs.size
      && lhs.ignoresSafeArea == rhs.ignoresSafeArea
      && lhs.backgroundOpacity == rhs.backgroundOpacity
      && lhs.cacheRemoteAvatar == rhs.cacheRemoteAvatar
      && lhs.hasConfiguredPhoto == rhs.hasConfiguredPhoto
      && lhs.remoteUrl == rhs.remoteUrl
      && lhs.localUrl == rhs.localUrl
      && lhs.prefersExplicitLocalSource == rhs.prefersExplicitLocalSource
      && lhs.profilePhotoId == rhs.profilePhotoId
      && lhs.photoTransparent == rhs.photoTransparent
      && lhs.circleBorderColor == rhs.circleBorderColor
      && Self.avatarIdentity(
        stableAvatarIdentity: lhs.stableAvatarIdentity,
        remoteUrl: lhs.remoteUrl,
        localUrl: lhs.localUrl,
        userId: lhs.userId
      ) == Self.avatarIdentity(
        stableAvatarIdentity: rhs.stableAvatarIdentity,
        remoteUrl: rhs.remoteUrl,
        localUrl: rhs.localUrl,
        userId: rhs.userId
      )
  }

  let firstName: String?
  let lastName: String?
  let email: String?
  let username: String?
  let size: CGFloat
  let ignoresSafeArea: Bool
  let userId: Int64
  let backgroundOpacity: Double
  let cacheRemoteAvatar: Bool
  let hasConfiguredPhoto: Bool

  var stableAvatarIdentity: String?
  /// The current photo's ID; its sizes load by (user, photo ID, size).
  var profilePhotoId: Int64?
  /// The photo's stripped thumbnail, drawn blurred while a size loads.
  var strippedThumb: Data?
  /// Some part of the photo is see-through, so it shows whole; nil when its pixels have to say.
  var photoTransparent: Bool?
  var remoteUrl: URL?
  var localUrl: URL?
  private var prefersExplicitLocalSource = false
  private var circleBorderColor: Color?

  let nameForInitials: String
  let showsPersonSymbol: Bool

  @Environment(\.displayScale) private var displayScale
  /// The photo that failed to load, by cache key. A transparent one then shows what an opaque one
  /// does, so a broken photo is never just an empty space.
  @State private var failedCacheKey: String?

  public nonisolated static func getNameForInitials(user: User) -> String {
    avatarPresentation(
      firstName: user.firstName,
      lastName: user.lastName,
      email: user.email,
      username: user.username,
      stableIdentifier: "user:\(user.id)"
    ).seed
  }

  public init(
    user: User,
    size: CGFloat = 32,
    ignoresSafeArea: Bool = false,
    backgroundOpacity: Double = 1.0,
    cacheRemoteAvatar: Bool = true,
    localAvatarURL: URL? = nil
  ) {
    userId = user.id
    firstName = user.firstName
    lastName = user.lastName
    email = user.email
    username = user.username
    self.size = size
    remoteUrl = user.getRemoteURL()
    localUrl = Self.existingFileUrl(localAvatarURL) ?? Self.existingFileUrl(user.getLocalURL())
    prefersExplicitLocalSource = Self.existingFileUrl(localAvatarURL) != nil
    stableAvatarIdentity = user.stableAvatarIdentity
    profilePhotoId = user.profilePhotoId
    strippedThumb = user.profileStrippedThumb
    // A photo just picked shows before the server knows it; the user's row still describes the old one.
    photoTransparent = prefersExplicitLocalSource ? nil : user.profilePhotoTransparent
    hasConfiguredPhoto = stableAvatarIdentity != nil || remoteUrl != nil || localUrl != nil
    self.ignoresSafeArea = ignoresSafeArea
    self.backgroundOpacity = backgroundOpacity
    self.cacheRemoteAvatar = cacheRemoteAvatar
    let presentation = Self.avatarPresentation(
      firstName: user.firstName,
      lastName: user.lastName,
      email: user.email,
      username: user.username,
      stableIdentifier: "user:\(user.id)"
    )
    nameForInitials = presentation.seed
    showsPersonSymbol = presentation.showsPersonSymbol
  }

  public init(
    userInfo: UserInfo,
    size: CGFloat = 32,
    ignoresSafeArea: Bool = false,
    backgroundOpacity: Double = 1.0,
    cacheRemoteAvatar: Bool = true
  ) {
    let user = userInfo.user
    userId = user.id
    remoteUrl = user.getRemoteURL() // ?? userInfo.profilePhoto?.first?.getRemoteURL()
    localUrl = Self.existingFileUrl(user.getLocalURL()) // ?? userInfo.profilePhoto?.first?.getLocalURL()
    stableAvatarIdentity = userInfo.stableAvatarIdentity
    profilePhotoId = user.profilePhotoId
    strippedThumb = user.profileStrippedThumb
    photoTransparent = user.profilePhotoTransparent
    hasConfiguredPhoto = stableAvatarIdentity != nil || remoteUrl != nil || localUrl != nil
    firstName = user.firstName
    lastName = user.lastName
    email = user.email
    username = user.username
    self.size = size
    self.ignoresSafeArea = ignoresSafeArea
    self.backgroundOpacity = backgroundOpacity
    self.cacheRemoteAvatar = cacheRemoteAvatar
    let presentation = Self.avatarPresentation(
      firstName: user.firstName,
      lastName: user.lastName,
      email: user.email,
      username: user.username,
      stableIdentifier: "user:\(user.id)"
    )
    nameForInitials = presentation.seed
    showsPersonSymbol = presentation.showsPersonSymbol
  }

  /// Creates an avatar from values that were prepared off the main actor.
  /// Callers are responsible for validating `localURL` before constructing the view.
  public init(
    userID: Int64,
    firstName: String?,
    lastName: String?,
    email: String?,
    username: String?,
    stableAvatarIdentity: String?,
    profilePhotoID: Int64? = nil,
    strippedThumb: Data? = nil,
    photoTransparent: Bool? = nil,
    remoteURL: URL?,
    localURL: URL?,
    size: CGFloat = 32,
    ignoresSafeArea: Bool = false,
    backgroundOpacity: Double = 1.0,
    cacheRemoteAvatar: Bool = true
  ) {
    userId = userID
    self.firstName = firstName
    self.lastName = lastName
    self.email = email
    self.username = username
    self.stableAvatarIdentity = stableAvatarIdentity
    profilePhotoId = profilePhotoID
    self.strippedThumb = strippedThumb
    self.photoTransparent = photoTransparent
    remoteUrl = remoteURL
    localUrl = localURL
    hasConfiguredPhoto = stableAvatarIdentity != nil || profilePhotoID != nil || remoteURL != nil || localURL != nil
    self.size = size
    self.ignoresSafeArea = ignoresSafeArea
    self.backgroundOpacity = backgroundOpacity
    self.cacheRemoteAvatar = cacheRemoteAvatar
    let presentation = Self.avatarPresentation(
      firstName: firstName,
      lastName: lastName,
      email: email,
      username: username,
      stableIdentifier: stableAvatarIdentity ?? "user:\(userID)"
    )
    nameForInitials = presentation.seed
    showsPersonSymbol = presentation.showsPersonSymbol
  }

  public init(
    apiUser: ApiUser,
    size: CGFloat = 32,
    ignoresSafeArea: Bool = false,
    backgroundOpacity: Double = 1.0,
    cacheRemoteAvatar: Bool = true
  ) {
    userId = apiUser.id
    firstName = apiUser.firstName
    lastName = apiUser.lastName
    email = apiUser.email
    username = apiUser.username
    stableAvatarIdentity = apiUser.avatarFileUniqueID.map { "unique:\($0)" }
    remoteUrl = apiUser.avatarURL
    photoTransparent = apiUser.avatarTransparent
    self.size = size
    self.ignoresSafeArea = ignoresSafeArea
    self.backgroundOpacity = backgroundOpacity
    self.cacheRemoteAvatar = cacheRemoteAvatar
    hasConfiguredPhoto = apiUser.hasConfiguredProfilePhoto
    let presentation = Self.avatarPresentation(
      firstName: apiUser.firstName,
      lastName: apiUser.lastName,
      email: apiUser.email,
      username: apiUser.username,
      stableIdentifier: "user:\(apiUser.id)"
    )
    nameForInitials = presentation.seed
    showsPersonSymbol = presentation.showsPersonSymbol
  }

  /// A hairline just inside the avatar's circle, for avatars that overlap. A transparent photo has no
  /// circle to line.
  public func circleBorder(_ color: Color) -> UserAvatar {
    var avatar = self
    avatar.circleBorderColor = color
    return avatar
  }

  @ViewBuilder
  private var circleBorderLine: some View {
    if let circleBorderColor {
      Circle().strokeBorder(circleBorderColor, lineWidth: 1)
    }
  }

  /// The blurred stripped thumbnail when the photo has one, else a gray circle.
  @ViewBuilder
  public var placeholder: some View {
    if let strippedThumb, profilePhotoId != nil {
      AvatarStrippedThumbnail(bytes: strippedThumb)
        .frame(width: size, height: size)
        .background(Color.gray.opacity(0.5))
        .clipShape(Circle())
        .fixedSize()
    } else {
      Circle().fill(Color.gray.opacity(0.5)).frame(width: size, height: size).fixedSize()
    }
  }

  /// What a photo shows while it loads: the placeholder on the gradient, in its circle.
  @ViewBuilder
  private var loadingPlaceholder: some View {
    placeholder
      .background(backgroundGradient, in: Circle())
      .overlay { circleBorderLine }
  }

  @ViewBuilder
  public var initials: some View {
    InitialsCircle(
      name: nameForInitials,
      size: size,
      symbol: showsPersonSymbol ? "person.fill" : nil,
      backgroundOpacity: backgroundOpacity
    )
    .equatable()
    .frame(width: size, height: size)
    .fixedSize()
  }

  private var backgroundGradient: LinearGradient {
    let style = InlineAvatarStyle.resolved(seed: nameForInitials)
    return LinearGradient(
      gradient: Gradient(stops: style.gradientStops.map {
        .init(color: Color(avatarColor: $0.color), location: $0.location)
      }),
      startPoint: .top,
      endPoint: .bottom
    )
  }

  private nonisolated static func avatarPresentation(
    firstName: String?,
    lastName: String?,
    email: String?,
    username: String?,
    stableIdentifier: String
  ) -> InlineUserAvatarPresentation {
    InlineAvatarPresentation.user(identity: .init(
      firstName: firstName,
      lastName: lastName,
      displayName: nil,
      email: email,
      username: username,
      stableIdentifier: stableIdentifier
    ))
  }

  var imageSource: UserAvatarImageSource? {
    UserAvatarImageSource(
      userID: userId,
      photoID: profilePhotoId,
      identity: stableAvatarIdentity,
      remoteURL: remoteUrl,
      localURL: localUrl,
      scale: renderScale,
      pointSize: size,
      prefersExplicitLocalSource: prefersExplicitLocalSource
    )
  }

  var avatarCacheKey: String? { imageSource?.cacheKey }

  private nonisolated static func avatarIdentity(
    stableAvatarIdentity: String?,
    remoteUrl: URL?,
    localUrl: URL?,
    userId: Int64
  ) -> String {
    if let stableAvatarIdentity,
       localUrl != nil || stableAvatarIdentity.hasPrefix("local:") == false {
      return stableAvatarIdentity
    }

    return remoteUrl?.absoluteString
      ?? localUrl?.lastPathComponent
      ?? "user:\(userId)"
  }

  private var targetSize: CGSize {
    let side = max(size, 1)
    return CGSize(width: side, height: side)
  }

  private var renderScale: CGFloat {
    max(displayScale, 1)
  }

  @ViewBuilder
  public var avatar: some View {
    if let imageSource {
      KFImage(source: imageSource.kingfisherSource)
        .setProcessor(DownsamplingImageProcessor(size: targetSize))
        .scaleFactor(renderScale)
        .cacheOriginalImage()
        .loadDiskFileSynchronously()
        .retry(maxCount: 1, interval: .seconds(1))
        // Finish avatar requests through row reuse so they can populate the shared cache.
        .reducePriorityOnDisappear(true)
        .placeholder {
          // Nothing while a transparent photo loads: its thumbnail has a solid background, so either
          // placeholder would show a circle that the photo then replaces.
          if photoTransparent == true {
            Color.clear.frame(width: size, height: size).fixedSize()
          } else {
            loadingPlaceholder
          }
        }
        .imageModifier(AvatarPhotoShapeRecorder(cacheKey: imageSource.cacheKey, isKnown: photoTransparent != nil))
        .onSuccess { _ in
          cacheRemoteAvatarIfNeeded(source: imageSource)
        }
        .onFailure { error in
          guard !error.isTaskCancelled, !error.isNotCurrentTask else { return }
          failedCacheKey = imageSource.cacheKey
        }
        .contentConfigure { image in
          let shape = photoTransparent.map { AvatarPhotoShape(transparent: $0) }
            ?? AvatarPhotoShapes.shape(for: imageSource.cacheKey)
          return AvatarPhotoView(image: image, shape: shape, size: size)
            .overlay {
              if shape == .circle { circleBorderLine }
            }
        }
        .frame(width: size, height: size)
        .fixedSize()
        // KFImage keeps the placeholder it started with, so this one goes behind it.
        .background {
          if photoTransparent == true, failedCacheKey == imageSource.cacheKey {
            loadingPlaceholder
          }
        }
    } else if hasConfiguredPhoto {
      placeholder
        .overlay { circleBorderLine }
    } else {
      initials
        .overlay { circleBorderLine }
    }
  }

  public var body: some View {
    if ignoresSafeArea {
      avatar
        // Important so the toolbar safe area doesn't affect it
        .ignoresSafeArea(.all)
    } else {
      avatar
    }
  }

  private func cacheRemoteAvatarIfNeeded(source: UserAvatarImageSource) {
    guard cacheRemoteAvatar else { return }
    if case let .peerPhoto(_, photoID, _) = source.origin {
      UserAvatarMirror.shared.mirrorPeerPhoto(userId: userId, photoID: photoID, localURL: localUrl)
      return
    }
    guard let sourceUrl = source.url, sourceUrl.isFileURL == false else { return }
    guard localUrl?.lastPathComponent.hasPrefix(User.remoteProfilePhotoCacheFilePrefix) != true else { return }

    UserAvatarMirror.shared.mirror(
      userId: userId,
      sourceURL: sourceUrl,
      expectedAvatarIdentity: stableAvatarIdentity
    ) {
      try await source.originalImageData()
    }
  }

  private static func existingFileUrl(_ url: URL?) -> URL? {
    guard let url else { return nil }
    guard url.isFileURL else { return url }
    return FileManager.default.fileExists(atPath: url.path) ? url : nil
  }
}

#Preview("UserAvatar") {
  HStack(spacing: 16) {
    UserAvatar(
      user: User(id: 1, email: "ada@example.com", firstName: "Ada", lastName: "Lovelace"),
      size: 64
    )

    UserAvatar(
      user: User(id: 2, email: "grace@example.com", firstName: "Grace", lastName: "Hopper"),
      size: 48
    )

    UserAvatar(
      user: User(id: 3, email: nil, firstName: nil),
      size: 32
    )
  }
  .padding(24)
}
