#if DEBUG
import AppKit
import AVFoundation
import CoreImage

/// Draws the app's windows into PNG files, page by page. Unlike a screenshot this works while the screen is locked.
@MainActor
enum WindowPictures {
  static func write(to folder: URL, maximumPages: Int = 5) async {
    try? FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
    for (index, window) in NSApp.windows.filter(\.isVisible).enumerated() {
      guard let view = window.contentView, view.bounds.width > 100, view.bounds.height > 100 else { continue }
      let scroll = largestScrollView(in: view)
      let clip = scroll?.contentView
      let last = max(0, (scroll?.documentView?.frame.height ?? 0) - (clip?.bounds.height ?? 0))
      let step = (clip?.bounds.height ?? 0) * 0.8
      let goesUp = (clip?.bounds.minY ?? 0) > last / 2
      for page in 0 ..< maximumPages {
        try? await png(of: view)?.write(to: folder.appendingPathComponent("\(index)-\(page).png"))
        guard let scroll, let clip, step > 0 else { break }
        let next = min(last, max(0, clip.bounds.minY + (goesUp ? -step : step)))
        guard abs(next - clip.bounds.minY) > 1 else { break }
        clip.scroll(to: NSPoint(x: clip.bounds.minX, y: next))
        scroll.reflectScrolledClipView(clip)
        try? await Task.sleep(for: .seconds(1.5))
      }
    }
    try? Data().write(to: folder.appendingPathComponent("done"))
  }

  private static func largestScrollView(in view: NSView) -> NSScrollView? {
    var views = [view], found: [NSScrollView] = []
    while let next = views.popLast() {
      if let scroll = next as? NSScrollView, !scroll.isHiddenOrHasHiddenAncestor { found.append(scroll) }
      views += next.subviews
    }
    return found.max { $0.frame.width * $0.frame.height < $1.frame.width * $1.frame.height }
  }

  private static func png(of view: NSView) async -> Data? {
    let scale = 2.0
    guard let layer = view.layer, let image = NSBitmapImageRep(
      bitmapDataPlanes: nil, pixelsWide: Int(view.bounds.width * scale), pixelsHigh: Int(view.bounds.height * scale),
      bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0
    ), let context = NSGraphicsContext(bitmapImageRep: image)?.cgContext else { return nil }
    context.setFillColor(NSColor.windowBackgroundColor.cgColor)
    context.fill(CGRect(x: 0, y: 0, width: image.pixelsWide, height: image.pixelsHigh))
    context.scaleBy(x: scale, y: scale)
    if layer.contentsAreFlipped() {
      context.translateBy(x: 0, y: view.bounds.height)
      context.scaleBy(x: 1, y: -1)
    }
    // A layer draws everything but video: lend each player the frame it shows.
    let pictures = await videoPictures(in: layer)
    CATransaction.begin()
    CATransaction.setDisableActions(true)
    let frames = pictures.map { player, picture in
      let frame = CALayer()
      frame.frame = player.bounds
      frame.contents = picture
      player.addSublayer(frame)
      return frame
    }
    CATransaction.commit()
    CATransaction.flush()
    // What is on screen: the message list's own layer keeps the place it scrolled from until a display draws it.
    (layer.presentation() ?? layer).render(in: context)
    CATransaction.begin()
    CATransaction.setDisableActions(true)
    frames.forEach { $0.removeFromSuperlayer() }
    CATransaction.commit()
    return image.representation(using: .png, properties: [:])
  }

  private static func videoPictures(in root: CALayer) async -> [(AVPlayerLayer, CGImage)] {
    var layers = [root], pictures: [(AVPlayerLayer, CGImage)] = []
    while let next = layers.popLast() {
      layers += next.sublayers ?? []
      guard let layer = next as? AVPlayerLayer, layer.isReadyForDisplay else { continue }
      if let buffer = layer.displayedPixelBuffer() {
        let picture = CIImage(cvPixelBuffer: buffer)
        if let image = CIContext().createCGImage(picture, from: picture.extent) { pictures.append((layer, image)) }
      } else if let item = layer.player?.currentItem {
        // Nothing is displayed while the screen is locked: take the frame the player is at from the file.
        let generator = AVAssetImageGenerator(asset: item.asset)
        generator.appliesPreferredTrackTransform = true
        if let image = try? await generator.image(at: item.currentTime()).image { pictures.append((layer, image)) }
      }
    }
    return pictures
  }
}
#endif
