import SwiftUI
#if canImport(UIKit)
import UIKit
public typealias AvatarPlatformImage = UIImage
#else
import AppKit
public typealias AvatarPlatformImage = NSImage
#endif

public extension AvatarPhotoShape {
  init(_ image: AvatarPlatformImage) {
    #if canImport(UIKit)
    let cgImage = image.cgImage
    #else
    let cgImage = image.cgImage(forProposedRect: nil, context: nil, hints: nil)
    #endif
    self = cgImage.map { AvatarPhotoShape($0) } ?? .circle
  }
}

/// A profile photo drawn in its shape.
public struct AvatarPhotoView: View {
  private let image: Image
  private let shape: AvatarPhotoShape
  private let size: CGFloat

  public init(image: AvatarPlatformImage, size: CGFloat) {
    #if canImport(UIKit)
    self.init(image: Image(uiImage: image), shape: AvatarPhotoShape(image), size: size)
    #else
    self.init(image: Image(nsImage: image), shape: AvatarPhotoShape(image), size: size)
    #endif
  }

  public init(image: Image, shape: AvatarPhotoShape, size: CGFloat) {
    self.image = image
    self.shape = shape
    self.size = size
  }

  public var body: some View {
    switch shape {
    case .circle:
      image
        .resizable()
        // For non-square profile photos.
        .aspectRatio(contentMode: .fill)
        .frame(width: size, height: size)
        .clipShape(Circle())
    case .cutout:
      image
        .resizable()
        .aspectRatio(contentMode: .fit)
        .frame(width: size, height: size)
    }
  }
}
