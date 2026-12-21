import CoreText
import InlineKit
import SwiftUI

#if os(macOS)
private typealias PlatformFont = NSFont
private typealias PlatformColor = NSColor
#else
private typealias PlatformFont = UIFont
private typealias PlatformColor = UIColor
#endif

/// Icons for agents people commonly send through. An agent without one gets
/// no badge, only the "Sent via" label.
///
/// Every icon fills its disc edge to edge: at 12–14pt a logo inset on a white
/// disc, or an app icon with its own margins, shrinks to a few unreadable pixels.
public enum MessageViaAgentIcon {
  enum Glyph {
    /// An image from the agent icon catalog; `tint` recolors a one-color mark.
    case asset(String, tint: CGColor?)
    /// Text drawn in a bold monospaced face, such as Codex's prompt.
    case text(String)
  }

  struct Icon {
    /// The disc, shaded from its top left to its bottom right.
    let background: [CGColor]
    let glyph: Glyph
    /// Glyph size as a fraction of the badge diameter.
    let glyphScale: CGFloat
    /// A light disc needs a hairline to read on light backgrounds.
    let isLight: Bool
  }

  static func icon(for agentId: String) -> Icon? {
    switch agentId {
      case "claude-code", "claude":
        Icon(
          background: [color(0.851, 0.467, 0.341)],
          glyph: .asset("AgentIconClaude", tint: color(1, 1, 1)),
          glyphScale: 0.84,
          isLight: false
        )
      case "codex":
        Icon(
          background: [color(0.55, 0.56, 1.0), color(0.25, 0.33, 0.93)],
          glyph: .text(">_"),
          glyphScale: 0.54,
          isLight: false
        )
      case "chatgpt":
        // The asset is the whole badge: a black disc with the logo.
        Icon(background: [color(0, 0, 0)], glyph: .asset("AgentIconChatGPT", tint: nil), glyphScale: 1, isLight: false)
      case "opencode":
        Icon(background: [color(1, 1, 1)], glyph: .asset("AgentIconOpenCode", tint: nil), glyphScale: 1, isLight: true)
      default:
        nil
    }
  }

  private static func color(_ red: CGFloat, _ green: CGFloat, _ blue: CGFloat) -> CGColor {
    CGColor(srgbRed: red, green: green, blue: blue, alpha: 1)
  }

  /// Whether `mark` draws a badge: a bot always does, an agent only with an icon.
  public static func hasBadge(_ mark: MessageViaPresentation.Mark?) -> Bool {
    switch mark {
      case .bot: true
      case let .agent(id): icon(for: id) != nil
      case nil: false
    }
  }

  @MainActor private static var images: [String: CGImage] = [:]

  /// The whole badge for `agentId`, `size` points across, or nil for an agent without an icon. Drawn once
  /// per size and scale: every message from an agent shows the same few images.
  @MainActor
  static func image(for agentId: String, size: CGFloat, scale: CGFloat) -> CGImage? {
    let key = "\(agentId)|\(size)|\(scale)"
    if let image = images[key] { return image }
    guard let icon = icon(for: agentId), let image = draw(icon, size: size, scale: scale) else { return nil }
    images[key] = image
    return image
  }

  @MainActor
  private static func draw(_ icon: Icon, size: CGFloat, scale: CGFloat) -> CGImage? {
    let pixels = Int((size * scale).rounded(.up))
    guard pixels > 0,
          let space = CGColorSpace(name: CGColorSpace.sRGB),
          let context = CGContext(
            data: nil, width: pixels, height: pixels, bitsPerComponent: 8, bytesPerRow: 0,
            space: space, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
          ),
          let gradient = CGGradient(
            colorsSpace: space, colors: [icon.background[0], icon.background[icon.background.count - 1]] as CFArray,
            locations: nil
          )
    else { return nil }
    context.scaleBy(x: CGFloat(pixels) / size, y: CGFloat(pixels) / size)
    context.interpolationQuality = .high
    let disc = CGRect(x: 0, y: 0, width: size, height: size)
    context.addEllipse(in: disc)
    context.clip()
    // The origin is the bottom left.
    context.drawLinearGradient(gradient, start: CGPoint(x: 0, y: size), end: CGPoint(x: size, y: 0), options: [])

    let glyphSide = size * icon.glyphScale
    switch icon.glyph {
      case let .asset(name, tint):
        let box = disc.insetBy(dx: (size - glyphSide) / 2, dy: (size - glyphSide) / 2)
        draw(asset: name, tint: tint, fitting: box, scale: scale, in: context)
      case let .text(text):
        let line = CTLineCreateWithAttributedString(NSAttributedString(string: text, attributes: [
          .font: PlatformFont.monospacedSystemFont(ofSize: glyphSide, weight: .heavy),
          .foregroundColor: PlatformColor.white,
          .kern: -glyphSide * 0.08,
        ]))
        var ascent: CGFloat = 0, descent: CGFloat = 0
        let width = CGFloat(CTLineGetTypographicBounds(line, &ascent, &descent, nil))
        // On whole pixels, so the strokes stay sharp. The prompt sits low in its line box: lift it to its
        // optical center.
        let left = ((size - width) / 2 * scale).rounded() / scale
        let middle = (size - ascent + descent) / 2 + size * 0.03
        context.textPosition = CGPoint(x: left, y: ((middle * scale).rounded() + 1) / scale)
        CTLineDraw(line, context)
    }
    if icon.isLight {
      context.setStrokeColor(CGColor(srgbRed: 0, green: 0, blue: 0, alpha: 0.14))
      context.setLineWidth(0.5)
      context.strokeEllipse(in: disc.insetBy(dx: 0.25, dy: 0.25))
    }
    return context.makeImage()
  }

  @MainActor
  private static func draw(asset name: String, tint: CGColor?, fitting box: CGRect, scale: CGFloat, in context: CGContext) {
    #if os(macOS)
    guard let image = Bundle.module.image(forResource: name) else { return }
    #else
    guard let image = UIImage(named: name, in: .module, compatibleWith: UITraitCollection(displayScale: scale))
    else { return }
    #endif
    let fit = min(box.width / image.size.width, box.height / image.size.height)
    // On whole pixels: between them, a logo this small blurs.
    func snapped(_ length: CGFloat) -> CGFloat { (length * scale).rounded() / scale }
    let size = CGSize(width: snapped(image.size.width * fit), height: snapped(image.size.height * fit))
    let frame = CGRect(
      x: snapped(box.midX - size.width / 2), y: snapped(box.midY - size.height / 2), width: size.width, height: size.height
    )
    context.saveGState()
    context.beginTransparencyLayer(auxiliaryInfo: nil)
    #if os(macOS)
    NSGraphicsContext.saveGraphicsState()
    NSGraphicsContext.current = NSGraphicsContext(cgContext: context, flipped: false)
    image.draw(in: frame)
    NSGraphicsContext.restoreGraphicsState()
    #else
    // UIKit draws from the top left; turned over around its own middle, the frame stays in place.
    context.translateBy(x: 0, y: frame.minY + frame.maxY)
    context.scaleBy(x: 1, y: -1)
    UIGraphicsPushContext(context)
    image.draw(in: frame)
    UIGraphicsPopContext()
    #endif
    if let tint {
      context.setBlendMode(.sourceIn)
      context.setFillColor(tint)
      context.fill(frame)
    }
    context.endTransparencyLayer()
    context.restoreGState()
  }
}

/// The agent mark pinned to a sender's avatar when an agent sent the message
/// for them: the agent's icon, or the signing bot's avatar. Also where the badge
/// sits in the avatar. Message rows drawn without SwiftUI use `MessageViaBadgeView`.
public struct MessageViaBadge: View {
  let mark: MessageViaPresentation.Mark
  let size: CGFloat

  @Environment(\.displayScale) private var displayScale

  public init(mark: MessageViaPresentation.Mark, size: CGFloat) {
    self.mark = mark
    self.size = size
  }

  public var body: some View {
    Group {
      switch mark {
        case let .agent(id):
          if let image = MessageViaAgentIcon.image(for: id, size: size, scale: displayScale) {
            Image(decorative: image, scale: displayScale).resizable()
          }
        case let .bot(bot):
          UserAvatar(userInfo: bot, size: size, ignoresSafeArea: true)
      }
    }
    .frame(width: size, height: size)
    .accessibilityHidden(true)
  }

  /// Badge diameter for an avatar of `avatarSize`, so it reads at every size
  /// without covering the face.
  public static func diameter(forAvatar avatarSize: CGFloat) -> CGFloat {
    max(10, (avatarSize * 0.44).rounded())
  }

  /// Clear space between the badge and the avatar it is cut out of.
  public static func gap(forAvatar avatarSize: CGFloat) -> CGFloat {
    avatarSize < 24 ? 1 : 1.5
  }

  /// Where the badge sits in an avatar square of side `avatarSide`: its
  /// bottom-right corner, inside the square, so nothing spills outside the
  /// avatar's frame. Top-left origin.
  public static func frame(inAvatar avatarSide: CGFloat) -> CGRect {
    let diameter = diameter(forAvatar: avatarSide)
    return CGRect(x: avatarSide - diameter, y: avatarSide - diameter, width: diameter, height: diameter)
  }

  /// The hole cut out of the avatar under the badge, so the badge reads on any
  /// background without a ring painted in a guessed background color.
  public static func cutout(inAvatar avatarSide: CGFloat) -> CGRect {
    let gap = gap(forAvatar: avatarSide)
    return frame(inAvatar: avatarSide).insetBy(dx: -gap, dy: -gap)
  }

  /// The avatar's visible area with the badge's hole removed, top-left origin.
  /// Fill with the even-odd rule.
  public static func avatarMaskPath(inAvatar avatarSide: CGFloat) -> CGPath {
    let path = CGMutablePath()
    // The whole square: the avatar draws its own shape, and a cutout photo isn't a circle.
    path.addRect(CGRect(x: 0, y: 0, width: avatarSide, height: avatarSide))
    path.addEllipse(in: cutout(inAvatar: avatarSide))
    return path
  }
}

/// The avatar with the badge's hole removed, for SwiftUI masks.
private struct MessageViaAvatarMask: Shape {
  let avatarSide: CGFloat

  func path(in rect: CGRect) -> SwiftUI.Path {
    var path = SwiftUI.Path()
    path.addRect(rect)
    path.addEllipse(in: MessageViaBadge.cutout(inAvatar: avatarSide).offsetBy(dx: rect.minX, dy: rect.minY))
    return path
  }
}

/// An avatar with the agent badge in its bottom-right corner, drawn inside the
/// avatar's own square so nothing spills outside its frame. The avatar is cut
/// away around the badge. No badge when the agent has no icon.
public struct MessageViaAvatar<Avatar: View>: View {
  let avatarSize: CGFloat
  let mark: MessageViaPresentation.Mark?
  let avatar: Avatar

  public init(
    avatarSize: CGFloat,
    mark: MessageViaPresentation.Mark?,
    @ViewBuilder avatar: () -> Avatar
  ) {
    self.avatarSize = avatarSize
    self.mark = mark
    self.avatar = avatar()
  }

  public var body: some View {
    if let mark, MessageViaAgentIcon.hasBadge(mark) {
      let badge = MessageViaBadge.frame(inAvatar: avatarSize)
      ZStack(alignment: .topLeading) {
        avatar
          .frame(width: avatarSize, height: avatarSize)
          .mask(MessageViaAvatarMask(avatarSide: avatarSize).fill(style: FillStyle(eoFill: true)))
        MessageViaBadge(mark: mark, size: badge.width)
          .offset(x: badge.minX, y: badge.minY)
      }
      .frame(width: avatarSize, height: avatarSize)
    } else {
      avatar
        .frame(width: avatarSize, height: avatarSize)
    }
  }
}
