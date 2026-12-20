import AVFoundation
import UIKit

/// Small frames of a video on this device, for the preview over the scrubber. One frame is read
/// at a time, and then the newest one asked for since, so a fast scrub never queues up work.
@MainActor
final class MediaGalleryScrubFrames {
  static let maximumSize = CGSize(width: 140, height: 100)

  let url: URL
  var onFrame: ((UIImage) -> Void)?
  private let generator: AVAssetImageGenerator
  private let scale: CGFloat
  private var isReading = false
  private var wanted: Double?

  init(url: URL, scale: CGFloat) {
    self.url = url
    self.scale = scale
    generator = AVAssetImageGenerator(asset: AVURLAsset(url: url))
    generator.appliesPreferredTrackTransform = true
    generator.maximumSize = CGSize(width: Self.maximumSize.width * scale, height: Self.maximumSize.height * scale)
    // A nearby keyframe is close enough at this size, and much faster than the exact frame.
    generator.requestedTimeToleranceBefore = CMTime(seconds: 2, preferredTimescale: 600)
    generator.requestedTimeToleranceAfter = CMTime(seconds: 2, preferredTimescale: 600)
  }

  func request(seconds: Double) {
    wanted = seconds
    readNext()
  }

  /// Drops the frame still wanted; one being read arrives with nobody listening.
  func cancel() {
    wanted = nil
    onFrame = nil
  }

  private func readNext() {
    guard !isReading, let seconds = wanted else { return }
    wanted = nil
    isReading = true
    generator.generateCGImageAsynchronously(
      for: CMTime(seconds: seconds, preferredTimescale: 600)
    ) { [weak self] image, _, _ in
      Task { @MainActor [weak self] in
        guard let self else { return }
        isReading = false
        if let image { onFrame?(UIImage(cgImage: image, scale: scale, orientation: .up)) }
        readNext()
      }
    }
  }
}

/// The frame shown above the scrubber's thumb.
final class MediaGalleryScrubPreviewView: UIImageView {
  private(set) var isShowing = false

  init() {
    super.init(frame: .zero)
    contentMode = .scaleAspectFill
    clipsToBounds = true
    backgroundColor = .black
    layer.cornerRadius = 8
    layer.cornerCurve = .continuous
    isUserInteractionEnabled = false
    alpha = 0
  }

  @available(*, unavailable)
  required init?(coder: NSCoder) {
    fatalError("init(coder:) has not been implemented")
  }

  func show() {
    guard !isShowing else { return }
    isShowing = true
    UIView.animate(withDuration: 0.15, delay: 0, options: [.beginFromCurrentState]) { self.alpha = 1 }
  }

  func hide() {
    guard isShowing else { return }
    isShowing = false
    UIView.animate(withDuration: 0.15, delay: 0, options: [.beginFromCurrentState]) { self.alpha = 0 }
  }
}
