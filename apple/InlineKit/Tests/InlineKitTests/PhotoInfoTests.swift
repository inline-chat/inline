import Foundation
import InlineKit
import Testing

@Suite("PhotoInfo")
struct PhotoInfoTests {
  private func serverSized(local: [String: String] = [:]) -> PhotoInfo {
    func size(_ type: String, _ width: Int, _ height: Int) -> PhotoSize {
      PhotoSize(photoId: 50, type: type, width: width, height: height, size: width * height / 4,
                cdnUrl: "https://example.com/\(type)", localPath: local[type], fileUniqueId: "INP\(type)")
    }
    return PhotoInfo(photo: Photo(photoId: 50, format: .jpeg), sizes: [
      PhotoSize(photoId: 50, type: "s", width: 40, height: 30, size: 6, bytes: Data([1, 30, 40, 1, 2, 3])),
      size("f", 1600, 1200), size("e", 1280, 960), size("d", 800, 600), size("c", 320, 240),
    ])
  }

  @Test("each view loads the smallest size that fills it in pixels")
  func displaySizeFillsTheView() {
    let info = serverSized()
    func shown(_ width: Int, _ height: Int) -> String? {
      info.displayed(in: PhotoPixelBox(width: width, height: height)).displayPhotoSize()?.type
    }
    #expect(shown(120, 90) == "c") // reply preview, 40 pt at 3x
    #expect(shown(330, 248) == "c") // chat info grid cell, within the 8% tolerance
    #expect(shown(640, 480) == "d") // macOS bubble, 320 pt at 2x
    #expect(shown(840, 630) == "d") // landscape iOS bubble, 280 pt at 3x
    #expect(shown(1200, 900) == "e")
    #expect(shown(2000, 1500) == "f") // nothing fills it: the largest
    #expect(info.displayPhotoSize()?.type == "f") // no box: the viewer's full photo
    #expect(info.displayed(in: PhotoPixelBox(width: 640, height: 480)).downloadSourceKey()?.sizeType == "d")
  }

  @Test("an aspect-fill view needs the size that covers both edges")
  func aspectFillCoversBothEdges() {
    // A 4:3 photo cropped into a square 400 px view needs 533×400, so not "c".
    #expect(serverSized().displayed(in: PhotoPixelBox(width: 400, height: 400)).displayPhotoSize()?.type == "d")
  }

  @Test("a local file that fills the view wins over downloading a smaller size")
  func senderKeepsItsLocalFile() {
    let sender = serverSized(local: ["f": "sent.jpg"])
    let bubble = sender.displayed(in: PhotoPixelBox(width: 640, height: 480))
    #expect(bubble.displayPhotoSize()?.type == "f")
    #expect(bubble.downloadSourceKey()?.sizeType == "f")
    #expect(bubble.localPhotoSizeCandidates().first?.localPath == "sent.jpg")
    // A downloaded small size does not stand in for a larger view.
    let thumbnailCached = serverSized(local: ["c": "c.jpg"]).displayed(in: PhotoPixelBox(width: 640, height: 480))
    #expect(thumbnailCached.displayPhotoSize()?.type == "d")
  }

  @Test("old photos with only the full size keep loading it")
  func legacyFullOnly() {
    let info = PhotoInfo(photo: Photo(photoId: 51, format: .jpeg), sizes: [
      PhotoSize(photoId: 51, type: "f", width: 1600, height: 1200, size: 400_000, cdnUrl: "https://example.com/f"),
    ])
    #expect(info.displayed(in: PhotoPixelBox(width: 120, height: 90)).displayPhotoSize()?.type == "f")
    let unmeasured = PhotoInfo(photo: Photo(photoId: 52, format: .jpeg), sizes: [
      PhotoSize(photoId: 52, type: "f", cdnUrl: "https://example.com/f"),
    ])
    #expect(unmeasured.displayed(in: PhotoPixelBox(width: 120, height: 90)).displayPhotoSize()?.type == "f")
  }

  @Test("the display box is not stored")
  func displayBoxIsNotPersisted() throws {
    let info = serverSized().displayed(in: PhotoPixelBox(width: 640, height: 480))
    let decoded = try JSONDecoder().decode(PhotoInfo.self, from: JSONEncoder().encode(info))
    #expect(decoded.displayBox == nil)
    #expect(decoded.sizes.count == 5)
  }

  @Test("a metadata-only original cannot hide a usable smaller regular representation")
  func prefersLoadableRepresentationOverMetadata() {
    for local in [false, true] {
      let info = PhotoInfo(photo: Photo(photoId: 47, format: .jpeg), sizes: [
        PhotoSize(photoId: 47, type: "f", width: 1280, height: 960, size: 96_000, cdnUrl: "", localPath: ""),
        PhotoSize(photoId: 47, type: "c", width: 320, height: 240, size: 12_000,
                  cdnUrl: local ? nil : "https://example.com/c", localPath: local ? "c.jpg" : nil),
      ])
      #expect(info.hasDisplayablePreview)
      #expect(info.bestPhotoSize()?.type == "c")
    }
  }

  @Test("metadata-only photos retain their largest dimensions for placeholder layout")
  func metadataDimensions() {
    let info = PhotoInfo(photo: Photo(photoId: 48, format: .jpeg), sizes: [
      PhotoSize(photoId: 48, type: "c", width: 320, height: 240),
      PhotoSize(photoId: 48, type: "f", width: 1280, height: 960),
    ])
    #expect(!info.hasDisplayablePreview)
    #expect(info.bestPhotoSize()?.type == "f")
  }

  @Test("bestPhotoSize ignores stripped bytes when a regular photo size exists")
  func ignoresStrippedSizeForDisplaySelection() {
    let photo = Photo(photoId: 42, format: .jpeg)
    let info = PhotoInfo(
      photo: photo,
      sizes: [
        PhotoSize(photoId: 1, type: "s", width: 40, height: 30, size: 6, bytes: Data([1, 30, 40, 1, 2, 3])),
        PhotoSize(photoId: 1, type: "c", width: 320, height: 240, size: 12_000, cdnUrl: "https://example.com/c"),
        PhotoSize(photoId: 1, type: "f", width: 1280, height: 960, size: 96_000, cdnUrl: "https://example.com/f"),
      ]
    )

    #expect(info.bestPhotoSize()?.type == "f")
  }

  @Test("bestPhotoSize prefers the largest non-stripped legacy size")
  func prefersLargestLegacySize() {
    let photo = Photo(photoId: 43, format: .jpeg)
    let info = PhotoInfo(
      photo: photo,
      sizes: [
        PhotoSize(photoId: 1, type: "s", width: 40, height: 30, size: 6, bytes: Data([1, 30, 40, 1, 2, 3])),
        PhotoSize(photoId: 1, type: "b", width: 140, height: 140, size: 4_000, cdnUrl: "https://example.com/b"),
        PhotoSize(photoId: 1, type: "d", width: 800, height: 600, size: 48_000, cdnUrl: "https://example.com/d"),
      ]
    )

    #expect(info.bestPhotoSize()?.type == "d")
  }

  @Test("bestPhotoSize does not let a smaller cached size outrank a larger remote size")
  func keepsLargestRegularSizeAsPrimarySelection() {
    let photo = Photo(photoId: 45, format: .jpeg)
    let info = PhotoInfo(
      photo: photo,
      sizes: [
        PhotoSize(photoId: 1, type: "s", width: 40, height: 30, size: 6, bytes: Data([1, 30, 40, 1, 2, 3])),
        PhotoSize(photoId: 1, type: "b", width: 140, height: 140, size: 4_000, cdnUrl: "https://example.com/b", localPath: "b.jpg"),
        PhotoSize(photoId: 1, type: "f", width: 1280, height: 960, size: 96_000, cdnUrl: "https://example.com/f"),
      ]
    )

    #expect(info.bestPhotoSize()?.type == "f")
  }

  @Test("bestPhotoSize falls back to stripped when it is the only available size")
  func fallsBackToStrippedWhenNeeded() {
    let photo = Photo(photoId: 44, format: .jpeg)
    let info = PhotoInfo(
      photo: photo,
      sizes: [
        PhotoSize(photoId: 1, type: "s", width: 40, height: 30, size: 6, bytes: Data([1, 30, 40, 1, 2, 3])),
      ]
    )

    #expect(info.bestPhotoSize()?.type == "s")
    #expect(!info.hasDisplayablePreview)
  }

  @Test("displayable preview requires a loadable non-stripped representation")
  func displayablePreviewEligibility() {
    let photo = Photo(photoId: 46, format: .jpeg)
    let metadataOnly = PhotoInfo(
      photo: photo,
      sizes: [PhotoSize(photoId: 1, type: "f", width: 600, height: 600, size: 12_000)]
    )
    let remote = PhotoInfo(
      photo: photo,
      sizes: [PhotoSize(photoId: 1, type: "f", width: 600, height: 600, size: 12_000, cdnUrl: "https://example.com/f")]
    )
    let local = PhotoInfo(
      photo: photo,
      sizes: [PhotoSize(photoId: 1, type: "f", width: 600, height: 600, size: 12_000, localPath: "thumb.jpg")]
    )

    #expect(!metadataOnly.hasDisplayablePreview)
    #expect(remote.hasDisplayablePreview)
    #expect(local.hasDisplayablePreview)
  }

  @Test("local candidates keep the best explicit file first and deduplicate fallbacks")
  func localCandidateOrdering() {
    let info = PhotoInfo(photo: Photo(photoId: 49, format: .jpeg), sizes: [
      PhotoSize(photoId: 49, type: "b", width: 120, height: 90, size: 5_000, localPath: "small.jpg"),
      PhotoSize(photoId: 49, type: "c", width: 320, height: 240, size: 15_000, localPath: "medium.jpg"),
      PhotoSize(photoId: 49, type: "d", width: 800, height: 600, size: 30_000, localPath: "medium.jpg"),
      PhotoSize(photoId: 49, type: "f", width: 1_200, height: 900, size: 80_000,
                cdnUrl: "https://example.com/full.jpg"),
      PhotoSize(photoId: 49, type: "s", width: 40, height: 30, localPath: "stripped.jpg"),
    ])

    #expect(info.localPhotoSizeCandidates().compactMap(\.localPath) == ["medium.jpg", "small.jpg"])
  }

  @Test("download source identity changes only with the actual remote representation")
  func downloadSourceIdentity() {
    let base = PhotoInfo(photo: Photo(photoId: 50, format: .jpeg), sizes: [
      PhotoSize(photoId: 50, type: "f", width: 1_200, height: 900,
                cdnUrl: "https://example.com/photo.jpg?token=one"),
    ])
    var presentationChange = base
    presentationChange.sizes[0].width = 1_201
    var rotatedURL = base
    rotatedURL.sizes[0].cdnUrl = "https://example.com/photo.jpg?token=two"
    var differentType = base
    differentType.sizes[0].type = "d"
    var differentPhoto = base
    differentPhoto.photo.photoId = 51

    #expect(base.downloadSourceKey() == presentationChange.downloadSourceKey())
    #expect(base.downloadSourceKey() != rotatedURL.downloadSourceKey())
    #expect(base.downloadSourceKey() != differentType.downloadSourceKey())
    #expect(base.downloadSourceKey() != differentPhoto.downloadSourceKey())
  }
}
