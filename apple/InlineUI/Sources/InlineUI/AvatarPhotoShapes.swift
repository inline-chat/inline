import InlineAvatarCore
import Kingfisher
import os

/// Which cached avatar photos are cutouts, by cache key. Kingfisher's SwiftUI view gives its content
/// an `Image`, whose pixels can't be read, so each load records the shape just before the photo
/// shows and the first frame already has it.
enum AvatarPhotoShapes {
  private static let cutouts = OSAllocatedUnfairLock(initialState: Set<String>())

  static func record(_ image: KFCrossPlatformImage, for key: String) {
    let isCutout = AvatarPhotoShape(image) == .cutout
    cutouts.withLock { keys in
      if isCutout {
        keys.insert(key)
      } else if !keys.isEmpty {
        keys.remove(key)
      }
    }
  }

  static func shape(for key: String) -> AvatarPhotoShape {
    cutouts.withLock { $0.contains(key) } ? .cutout : .circle
  }
}

/// Records a photo's shape on every load, whether downloaded or cached. A type rather than a closure:
/// Kingfisher calls this on its own queue, and a closure written in a view's body would be bound to
/// the main actor and trap there.
struct AvatarPhotoShapeRecorder: ImageModifier {
  let cacheKey: String

  func modify(_ image: KFCrossPlatformImage) -> KFCrossPlatformImage {
    AvatarPhotoShapes.record(image, for: cacheKey)
    return image
  }
}
