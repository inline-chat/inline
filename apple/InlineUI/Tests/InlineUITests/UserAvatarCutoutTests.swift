#if os(macOS)
import AppKit
import InlineKit
import SwiftUI
import Testing

@testable import InlineUI

/// Renders both avatar views with a real photo file and reads the pixels back. No window is shown.
@Suite("User avatar cutouts")
@MainActor
struct UserAvatarCutoutTests {
  private static let size: CGFloat = 64

  @Test("a transparent photo shows whole with nothing behind it")
  func cutout() async throws {
    let user = try user(photo: Self.triangle)
    for render in [renderView(user), renderLayer(user)] {
      let bitmap = try await render.waitingForPhoto()
      // The triangle's foot reaches the corner a circle would cut off, and the space beside its
      // point, where the gradient used to show, is clear.
      #expect(bitmap.alpha(x: 3, y: 62) > 0.9)
      #expect(bitmap.alpha(x: 12, y: 20) < 0.05)
    }
  }

  @Test("an ordinary photo is still a circle")
  func photo() async throws {
    let user = try user(photo: Self.square)
    for render in [renderView(user), renderLayer(user)] {
      let bitmap = try await render.waitingForPhoto()
      #expect(bitmap.alpha(x: 3, y: 62) < 0.05)
      #expect(bitmap.alpha(x: 12, y: 20) > 0.9)
    }
  }

  @Test("a photo cached at one size keeps its shape at another")
  func cachedPhoto() async throws {
    let user = try user(photo: Self.triangle)
    _ = try await renderView(user, size: 32).waitingForPhoto()
    // Kingfisher resizes the cached original on its own queue, and records the shape there. Code
    // bound to the main actor would trap.
    let bitmap = try await renderView(user).waitingForPhoto()
    #expect(bitmap.alpha(x: 3, y: 62) > 0.9)
    #expect(bitmap.alpha(x: 12, y: 20) < 0.05)
  }

  @Test("a rounded icon keeps its own corners")
  func roundedIcon() async throws {
    let user = try user(photo: Self.roundedIcon)
    for render in [renderView(user), renderLayer(user)] {
      let bitmap = try await render.waitingForPhoto()
      // Inside the icon, outside the circle it used to be cropped to.
      #expect(bitmap.alpha(x: 8, y: 8) > 0.9)
      #expect(bitmap.alpha(x: 1, y: 1) < 0.05)
    }
  }

  @Test("what the server says is used instead of the pixels")
  func knownTransparency() async throws {
    for (transparent, cornerIsDrawn) in [(true, true), (false, false)] {
      let user = try user(photo: Self.square, transparent: transparent)
      for render in [renderView(user), renderLayer(user)] {
        let bitmap = try await render.waitingForPhoto()
        #expect((bitmap.alpha(x: 2, y: 2) > 0.9) == cornerIsDrawn)
      }
    }
  }

  @Test("nothing stands in for a transparent photo while it loads")
  func loading() throws {
    for (transparent, expected) in [(true, 0), (false, 1), (nil, 1)] as [(Bool?, Int)] {
      let user = missingPhoto(transparent: transparent)
      for render in [renderView(user), renderLayer(user)] {
        // Read in the same main-actor turn the view was placed in. Kingfisher reports a load on the
        // main queue, so this is still loading even though the file is missing.
        let bitmap = try Bitmap(render.view)
        #expect((bitmap.alpha(x: 32, y: 32) > 0.3 ? 1 : 0) == expected)
      }
    }
  }

  @Test("a photo that fails to load shows what an opaque one does, transparent or not")
  func failure() async throws {
    for transparent in [true, false, nil] as [Bool?] {
      let user = missingPhoto(transparent: transparent)
      for render in [renderView(user), renderLayer(user)] {
        // Kingfisher retries once, a second later, before it gives up.
        let bitmap = try await render.waiting(for: .seconds(5)) { $0.alpha(x: 32, y: 32) > 0.9 }
        let label = "\(type(of: render.view)), transparent: \(String(describing: transparent))"
        #expect(bitmap.alpha(x: 32, y: 32) > 0.9, "\(label)")
        #expect(bitmap.alpha(x: 3, y: 62) < 0.05, "\(label)")
      }
    }
  }

  // MARK: Rendering

  @MainActor
  private struct Render {
    let view: NSView

    /// The photos are yellow in the middle; initials, placeholders and gradients are not.
    func waitingForPhoto() async throws -> Bitmap {
      let bitmap = try await waiting(for: .seconds(20)) { $0.isPhotoYellow(x: 32, y: 40) }
      if !bitmap.isPhotoYellow(x: 32, y: 40) { Issue.record("The photo never showed") }
      return bitmap
    }

    /// The first rendering that passes `check`, or the last one when none does in time.
    func waiting(for duration: Duration, until check: (Bitmap) -> Bool) async throws -> Bitmap {
      let deadline = ContinuousClock.now + duration
      while ContinuousClock.now < deadline {
        let bitmap = try Bitmap(view)
        if check(bitmap) { return bitmap }
        try await Task.sleep(for: .milliseconds(20))
      }
      return try Bitmap(view)
    }
  }

  @MainActor
  private struct Bitmap {
    let rep: NSBitmapImageRep

    init(_ view: NSView) throws {
      view.layoutSubtreeIfNeeded()
      let rep = try Self.rep(for: view.bounds.size)
      if let layer = view.layer, view is UserAvatarLayerView {
        let context = try #require(NSGraphicsContext(bitmapImageRep: rep))
        layer.layoutIfNeeded()
        // The view is flipped; a bitmap context is not.
        context.cgContext.translateBy(x: 0, y: view.bounds.height)
        context.cgContext.scaleBy(x: 1, y: -1)
        layer.render(in: context.cgContext)
      } else {
        view.cacheDisplay(in: view.bounds, to: rep)
      }
      self.rep = rep
    }

    /// Always 2x and sRGB. A bitmap made for the display takes its color profile, which shifts colors
    /// enough to fail these checks.
    private static func rep(for size: NSSize) throws -> NSBitmapImageRep {
      let rep = try #require(NSBitmapImageRep(
        bitmapDataPlanes: nil, pixelsWide: Int(size.width) * 2, pixelsHigh: Int(size.height) * 2,
        bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false,
        colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0
      )?.retagging(with: .sRGB))
      rep.size = size
      return rep
    }

    /// In 64ths of the avatar's side, from the top left.
    private func color(x: Int, y: Int) -> NSColor? {
      rep.colorAt(x: x * rep.pixelsWide / 64, y: y * rep.pixelsHigh / 64)?.usingColorSpace(.sRGB)
    }

    func alpha(x: Int, y: Int) -> CGFloat { color(x: x, y: y)?.alphaComponent ?? -1 }

    func isPhotoYellow(x: Int, y: Int) -> Bool {
      guard let color = color(x: x, y: y) else { return false }
      return color.alphaComponent > 0.9 && color.redComponent > 0.8 && color.blueComponent < 0.35
    }
  }

  private func renderView(_ user: UserInfo, size: CGFloat = size) -> Render {
    let view = NSHostingView(rootView: UserAvatar(userInfo: user, size: size))
    return Render(view: placed(view, size: size))
  }

  private func renderLayer(_ user: UserInfo) -> Render {
    let view = UserAvatarLayerView()
    view.configure(with: user, size: Self.size)
    return Render(view: placed(view, size: Self.size))
  }

  private func placed<Content: NSView>(_ view: Content, size: CGFloat) -> Content {
    let bounds = NSRect(x: 0, y: 0, width: size, height: size)
    // SwiftUI starts loading once its view is in a window. This one is never ordered in.
    let window = NSWindow(contentRect: bounds, styleMask: .borderless, backing: .buffered, defer: true)
    window.isReleasedWhenClosed = false
    window.contentView?.addSubview(view)
    view.frame = bounds
    windows.windows.append(window)
    return view
  }

  private final class Windows { var windows: [NSWindow] = [] }
  private let windows = Windows()

  // MARK: Photos

  private static func triangle(_ context: CGContext) {
    context.move(to: CGPoint(x: 0, y: 0))
    context.addLine(to: CGPoint(x: 256, y: 0))
    context.addLine(to: CGPoint(x: 128, y: 256))
    context.closePath()
    context.fillPath()
  }

  private static func square(_ context: CGContext) {
    context.fill(CGRect(x: 0, y: 0, width: 256, height: 256))
  }

  private static func roundedIcon(_ context: CGContext) {
    let bounds = CGRect(x: 0, y: 0, width: 256, height: 256)
    context.addPath(CGPath(roundedRect: bounds, cornerWidth: 56, cornerHeight: 56, transform: nil))
    context.fillPath()
  }

  /// A user whose photo file is missing, so it never loads.
  private func missingPhoto(transparent: Bool?) -> UserInfo {
    var user = User(id: 42, email: nil, firstName: "Jared")
    user.profileCdnUrl = FileManager.default.temporaryDirectory
      .appending(path: "missing-\(UUID().uuidString).png").absoluteString
    user.profilePhotoTransparent = transparent
    return UserInfo(user: user)
  }

  private func user(photo draw: (CGContext) -> Void, transparent: Bool? = nil) throws -> UserInfo {
    let sRGB = try #require(CGColorSpace(name: CGColorSpace.sRGB))
    let context = try #require(CGContext(
      data: nil, width: 256, height: 256, bitsPerComponent: 8, bytesPerRow: 0,
      space: sRGB, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
    ))
    context.setFillColor(CGColor(srgbRed: 0.96, green: 0.78, blue: 0.1, alpha: 1))
    draw(context)
    let image = try #require(context.makeImage())
    let data = try #require(NSBitmapImageRep(cgImage: image).representation(using: .png, properties: [:]))
    let url = FileManager.default.temporaryDirectory.appending(path: "avatar-\(UUID().uuidString).png")
    try data.write(to: url)

    var user = User(id: 42, email: nil, firstName: "Jared")
    user.profileCdnUrl = url.absoluteString
    user.profilePhotoTransparent = transparent
    return UserInfo(user: user)
  }
}
#endif
