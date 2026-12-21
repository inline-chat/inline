import Foundation
import GRDB
import Testing
@testable import InlineKit
import InlineProtocol

@Suite("User profile photo graph")
struct UserProfilePhotoGraphTests {
  private func protocolUser(
    photoID: Int64?,
    stripped: Data? = nil,
    transparent: Bool? = nil,
    cdnURL: String? = nil,
    min: Bool = false
  ) -> InlineProtocol.User {
    .with {
      $0.id = 1
      $0.firstName = "User"
      if min { $0.min = true }
      if photoID != nil || cdnURL != nil {
        $0.profilePhoto = .with { photo in
          if let photoID { photo.photoID = photoID }
          if let stripped { photo.strippedThumb = stripped }
          if let transparent { photo.transparent = transparent }
          if let cdnURL { photo.cdnURL = cdnURL }
        }
      }
    }
  }

  @Test("saves the photo ID and stripped thumbnail, keeps them through min payloads, clears them on removal")
  func photoIDLifecycle() async throws {
    let database = AppDatabase.empty()
    try await database.dbWriter.write { db in
      let stripped = Data([1, 8, 8, 0xAB])
      var user = try User.save(db, user: protocolUser(photoID: 7, stripped: stripped))
      #expect(user.profilePhotoId == 7)
      #expect(user.profileStrippedThumb == stripped)
      #expect(user.stableAvatarIdentity == "photo:7")

      // A min projection without a photo field omits it; nothing changes.
      user = try User.save(db, user: protocolUser(photoID: nil, min: true))
      #expect(user.profilePhotoId == 7)
      #expect(user.profileStrippedThumb == stripped)

      // A new photo replaces both.
      user = try User.save(db, user: protocolUser(photoID: 8, stripped: Data([1, 4, 4])))
      #expect(user.profilePhotoId == 8)
      #expect(user.profileStrippedThumb == Data([1, 4, 4]))

      // A photo the server has only as an original shows through its URL, without a photo ID.
      user = try User.save(db, user: protocolUser(photoID: nil, cdnURL: "https://example.com/original.jpg"))
      #expect(user.profilePhotoId == nil)
      #expect(user.profileStrippedThumb == nil)
      #expect(user.profileCdnUrl == "https://example.com/original.jpg")

      // A full user without a photo removes it.
      user = try User.save(db, user: protocolUser(photoID: 9))
      user = try User.save(db, user: protocolUser(photoID: nil))
      #expect(user.profilePhotoId == nil)
      #expect(try User.fetchOne(db, id: 1)?.profilePhotoId == nil)
    }
  }

  @Test("saves whether the photo is transparent, with its own photo only")
  func transparency() async throws {
    let database = AppDatabase.empty()
    // Every `try` here is inside `#expect` or `save`, so the closure has to say it throws.
    try await database.dbWriter.write { (db: Database) throws in
      func save(_ user: InlineProtocol.User) throws -> Bool? {
        _ = try User.save(db, user: user)
        return try User.fetchOne(db, id: 1)?.profilePhotoTransparent
      }
      #expect(try save(protocolUser(photoID: 7, transparent: true)) == true)
      #expect(try save(protocolUser(photoID: nil, min: true)) == true)
      #expect(try save(protocolUser(photoID: 8, transparent: false)) == false)
      // A server that hasn't checked a new photo must not leave the old one's answer.
      #expect(try save(protocolUser(photoID: 9)) == nil)
      #expect(try ApiUser(from: protocolUser(photoID: 10, transparent: true)).saveFull(db).profilePhotoTransparent == true)
      // A legacy payload never says: the same photo keeps its answer, a new one has none.
      var legacy = ApiUser(from: protocolUser(photoID: nil))
      legacy.profilePhoto = nil
      #expect(try legacy.saveFull(db).profilePhotoTransparent == true)
      legacy.photo = [ApiPhoto(
        fileUniqueId: "new", width: 64, height: 64, fileSize: 10, mimeType: "image/jpeg",
        temporaryUrl: "https://example.com/new.jpg"
      )]
      #expect(try legacy.saveFull(db).profilePhotoTransparent == nil)
      #expect(try save(protocolUser(photoID: nil)) == nil)
    }
  }

  @Test("the legacy API user keeps the photo ID a protocol user brought")
  func legacySaveKeepsPhotoID() async throws {
    let database = AppDatabase.empty()
    try await database.dbWriter.write { db in
      _ = try User.save(db, user: protocolUser(photoID: 7, stripped: Data([1, 8, 8])))
      // setProfilePhoto's legacy projection carries the ID through ApiUser.
      let converted = try ApiUser(from: protocolUser(photoID: 8, stripped: Data([1, 2, 2]))).saveFull(db)
      #expect(converted.profilePhotoId == 8)
      // A legacy payload without a photo keeps it.
      var bare = ApiUser(from: protocolUser(photoID: nil))
      bare.profilePhoto = nil
      #expect(try bare.saveFull(db).profilePhotoId == 8)
    }
  }
}
