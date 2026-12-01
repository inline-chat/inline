import Foundation
import GRDB
import Testing
@testable import InlineKit
import InlineProtocol

@Suite("User profile photo graph")
struct UserProfilePhotoGraphTests {
  private func protocolUser(photoID: Int64?, stripped: Data? = nil, cdnURL: String? = nil, min: Bool = false) -> InlineProtocol.User {
    .with {
      $0.id = 1
      $0.firstName = "User"
      if min { $0.min = true }
      if photoID != nil || cdnURL != nil {
        $0.profilePhoto = .with { photo in
          if let photoID { photo.photoID = photoID }
          if let stripped { photo.strippedThumb = stripped }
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
