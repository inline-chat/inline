import CoreImage
import CoreImage.CIFilterBuiltins
import SwiftUI

/// A QR code for `text`, drawn dark on white with its quiet zone so it scans in dark mode too.
public struct QRCodeView: View {
  private let image: CGImage?

  public init(_ text: String) {
    image = QRCodeRenderer.image(for: text)
  }

  public var body: some View {
    Group {
      if let image {
        Image(decorative: image, scale: 1)
          .interpolation(.high)
          .resizable()
          .scaledToFit()
      } else {
        Color.clear
      }
    }
    .padding(12)
    .background(RoundedRectangle(cornerRadius: 14, style: .continuous).fill(Color.white))
    .accessibilityLabel(Text("QR code"))
  }
}

@MainActor
enum QRCodeRenderer {
  private static let context = CIContext(options: [.cacheIntermediates: false])
  private static var last: (text: String, image: CGImage)?

  /// Pixels per module: drawn larger than shown and scaled down, so edges stay
  /// sharp in every renderer (one pixel per module blurs when scaled up).
  private static let moduleScale: CGFloat = 16

  /// Codes change about every two minutes, so one cached image avoids redrawing on each view update.
  static func image(for text: String) -> CGImage? {
    if let last, last.text == text { return last.image }
    let filter = CIFilter.qrCodeGenerator()
    filter.message = Data(text.utf8)
    filter.correctionLevel = "M"
    guard let output = filter.outputImage?
      .samplingNearest()
      .transformed(by: CGAffineTransform(scaleX: moduleScale, y: moduleScale)),
      let image = context.createCGImage(output, from: output.extent.integral)
    else { return nil }
    last = (text, image)
    return image
  }
}
