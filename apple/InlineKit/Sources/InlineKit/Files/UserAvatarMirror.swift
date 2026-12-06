import Auth
import Foundation
import Logger

/// Copies a remote avatar into the profile cache once per account and photo, however many
/// avatar views show it. Per-view tracking let every new row repeat the fetch and write.
@MainActor
public final class UserAvatarMirror {
  public static let shared = UserAvatarMirror()

  /// How long a failed photo is left alone, so views appearing meanwhile don't repeat the work.
  static let retryDelay: Duration = .seconds(5 * 60)

  private struct Key: Hashable {
    let userId: Int64
    var sourceURL: URL?
    var avatarIdentity: String?
    var photoID: Int64?
  }

  /// The size kept for a peer photo: enough for notifications, intents, widgets and the share sheet.
  static let peerPhotoSize = ProfilePhotoSize.medium

  private enum State {
    case running
    case mirrored
    case failed(ContinuousClock.Instant)
  }

  private let auth: AuthHandle
  private let database: AppDatabase
  private let directory: URL?
  private let clock = ContinuousClock()
  private var account: AuthAccountMutationToken?
  private var states: [Key: State] = [:]

  init(auth: AuthHandle = Auth.shared.handle, database: AppDatabase = .shared, directory: URL? = nil) {
    self.auth = auth
    self.database = database
    self.directory = directory
  }

  /// Starts mirroring unless this photo is already mirrored, in flight or failed recently.
  /// Returns the started work, or nil when nothing was started.
  @discardableResult
  public func mirror(
    userId: Int64,
    sourceURL: URL,
    expectedAvatarIdentity: String?,
    fetchOriginal: @escaping @MainActor @Sendable () async throws -> Data
  ) -> Task<Void, Never>? {
    start(
      Key(userId: userId, sourceURL: sourceURL, avatarIdentity: expectedAvatarIdentity),
      fetch: fetchOriginal
    )
  }

  /// Mirrors a user's current peer photo. Views load sizes into the image cache by photo ID; the
  /// profile file is what notifications, intents, widgets and the share sheet read, so it has to
  /// follow the photo too. `localURL` is the user's current profile file, if it exists.
  @discardableResult
  public func mirrorPeerPhoto(
    userId: Int64,
    photoID: Int64,
    localURL: URL?,
    fetch: (@MainActor @Sendable () async throws -> Data)? = nil
  ) -> Task<Void, Never>? {
    if localURL?.lastPathComponent.hasPrefix(User.peerPhotoCacheFilePrefix(photoID: photoID)) == true {
      return nil
    }
    let auth = auth
    return start(Key(userId: userId, photoID: photoID)) {
      if let fetch { return try await fetch() }
      return try await PeerPhotoDownload.data(
        userID: userId,
        photoID: photoID,
        size: Self.peerPhotoSize,
        priority: .background,
        auth: auth
      )
    }
  }

  private func start(
    _ key: Key,
    fetch fetchOriginal: @escaping @MainActor @Sendable () async throws -> Data
  ) -> Task<Void, Never>? {
    guard let account = try? auth.beginAccountMutation() else { return nil }
    if account != self.account {
      // Progress belongs to the account it was made under.
      self.account = account
      states = [:]
    }

    let userId = key.userId
    switch states[key] {
      case .running, .mirrored:
        return nil
      case let .failed(failedAt) where clock.now - failedAt < Self.retryDelay:
        return nil
      case .failed, nil:
        break
    }
    states[key] = .running

    return Task { [auth, database, directory] in
      let outcome: State
      do {
        let data = try await fetchOriginal()
        try auth.validateAccountMutation(account)
        try await User.cacheImageData(
          userId: userId,
          data: data,
          expectedSourceURL: key.sourceURL,
          expectedAvatarIdentity: key.avatarIdentity,
          expectedPhotoID: key.photoID,
          accountToken: account,
          auth: auth,
          database: database,
          directory: directory
        )
        outcome = .mirrored
      } catch is UserAvatarCacheError {
        // The user's photo or signed link changed, or the user went away, while
        // this download ran. That is not a fault, but keep the backoff so views
        // still showing the old link do not fetch it again; the current photo
        // mirrors under its own key.
        Log.shared.debug("Skipped caching a superseded avatar download")
        outcome = .failed(clock.now)
      } catch {
        Log.shared.error("Failed to cache image", error: error)
        outcome = .failed(clock.now)
      }
      guard self.account == account else { return }
      states[key] = outcome
    }
  }
}
