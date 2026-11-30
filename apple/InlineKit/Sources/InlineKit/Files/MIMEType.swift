import Foundation

/// A media type such as `image/jpeg`. Uploads name their file's type with it.
public struct MIMEType: Hashable, Sendable {
  public var text: String

  public init(text: String) {
    self.text = text
  }

  public static let imageJpeg = MIMEType(text: "image/jpeg")
  public static let imagePng = MIMEType(text: "image/png")
}
