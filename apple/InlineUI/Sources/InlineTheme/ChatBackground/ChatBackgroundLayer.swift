import Foundation
import QuartzCore

/// Draws a chat's background: one picture of the paint, and copies of one repeating square of symbols above it. Nothing
/// here runs while the chat scrolls or sits still.
@MainActor
public final class ChatBackgroundLayer {
  /// Add it below the messages and keep its frame at the chat's bounds with `layout(in:)`.
  public let root = CALayer()

  private let field = CALayer()
  private let pattern = CALayer()
  private var tile: CGImage?
  private var look: ChatBackgroundLook?
  private var aspect: CGFloat = 0
  private var scale: CGFloat = 2
  /// Change with what they show, so a picture that arrives late for something old is dropped.
  private var fieldRevision = 0
  private var patternRevision = 0
  /// macOS puts a layer's origin at the bottom.
  private let isFlipped: Bool

  public init(isFlipped: Bool) {
    self.isFlipped = isFlipped
    root.masksToBounds = true
    root.actions = ["bounds": NSNull(), "position": NSNull(), "sublayers": NSNull()]
    field.actions = root.actions?.merging(["contents": NSNull()]) { first, _ in first }
    pattern.actions = root.actions
    root.addSublayer(field)
    root.addSublayer(pattern)
  }

  public func show(_ look: ChatBackgroundLook?, scale: CGFloat) {
    // Lines this faint don't need a phone's third pixel, which would more than double the memory.
    let scale = min(max(scale, 1), 2)
    guard look != self.look || scale != self.scale else { return }
    let old = self.look
    self.look = look
    self.scale = scale
    root.isHidden = look == nil
    if look?.paintOnly != old?.paintOnly {
      fieldRevision += 1
      field.removeAllAnimations()
      field.contents = nil
      showField()
    }
    patternRevision += 1
    showPattern()
  }

  public func layout(in bounds: CGRect) {
    guard root.frame != bounds else { return }
    root.frame = bounds
    field.frame = root.bounds
    pattern.frame = root.bounds
    if look != nil, needsNewAspect { showField() }
    placeTiles()
  }

  // MARK: - Paint

  private var wantedAspect: CGFloat { root.bounds.isEmpty ? 0 : root.bounds.width / root.bounds.height }

  /// A soft picture takes a little stretch unseen, and a sharp one is cropped, so a window that is being resized rarely
  /// draws again.
  private var needsNewAspect: Bool {
    aspect <= 0 || abs(log2(wantedAspect / aspect)) > (look?.isSharp == true ? 0.35 : 0.12)
  }

  private func showField() {
    aspect = wantedAspect
    // Without a size yet, `layout(in:)` comes back here.
    guard let look, aspect > 0 else { return }
    guard look.isSharp else {
      field.contentsGravity = .resize
      field.contents = ChatBackgroundField.image(look, aspect: aspect)
      return
    }
    field.contentsGravity = .resizeAspectFill
    let key = ChatBackgroundPictures.Key.paint(look, aspect: aspect)
    if let ready = ChatBackgroundPictures.shared.ready(key) {
      field.contents = ready
      return
    }
    // For the moment the full picture takes: the one for the old shape, or a small one.
    if field.contents == nil { field.contents = ChatBackgroundField.image(look, aspect: aspect) }
    let revision = fieldRevision, aspect = aspect
    Task { [weak self] in
      let picture = await ChatBackgroundPictures.shared.draw(key)
      guard let self, fieldRevision == revision, self.aspect == aspect, let picture else { return }
      field.contents = picture
      Self.fade(field)
    }
  }

  private static func fade(_ layer: CALayer) {
    let fade = CATransition()
    fade.type = .fade
    fade.duration = 0.25
    layer.add(fade, forKey: "fade")
  }

  // MARK: - Symbols

  private func showPattern() {
    guard let look, look.hasTile else {
      tile = nil
      placeTiles()
      return
    }
    let key = ChatBackgroundPictures.Key.square(look, scale: scale)
    if let ready = ChatBackgroundPictures.shared.ready(key) {
      tile = ready
      placeTiles()
      return
    }
    // The old symbols in the new colors would be wrong.
    tile = nil
    placeTiles()
    let revision = patternRevision
    Task { [weak self] in
      let picture = await ChatBackgroundPictures.shared.draw(key)
      guard let self, patternRevision == revision else { return }
      tile = picture
      Self.fade(pattern)
      placeTiles()
    }
  }

  private func placeTiles() {
    let bounds = root.bounds
    guard let tile, !bounds.isEmpty else {
      pattern.sublayers = nil
      return
    }
    let side = ChatBackgroundTile.side
    let columns = Int((bounds.width / side).rounded(.up)), rows = Int((bounds.height / side).rounded(.up))
    CATransaction.begin()
    CATransaction.setDisableActions(true)
    var layers = pattern.sublayers ?? []
    while layers.count > columns * rows { layers.removeLast().removeFromSuperlayer() }
    while layers.count < columns * rows {
      let layer = CALayer()
      pattern.addSublayer(layer)
      layers.append(layer)
    }
    for (index, layer) in layers.enumerated() {
      let x = CGFloat(index % columns) * side, y = CGFloat(index / columns) * side
      layer.frame = CGRect(x: x, y: isFlipped ? bounds.height - y - side : y, width: side, height: side)
      layer.contents = tile
    }
    CATransaction.commit()
  }
}

extension ChatBackgroundLook {
  /// Drawn at full size, away from the main thread; the rest is a few dozen pixels, made on the spot.
  var isSharp: Bool { shape == .ridges || photo != nil }

  /// Symbols, or grain over a gradient. One color and a photo need neither.
  var hasTile: Bool { symbols != .none || (photo == nil && shape != .flat) }
}

/// The last few drawn pictures, shared by every chat on screen.
@MainActor
public final class ChatBackgroundPictures {
  public static let shared = ChatBackgroundPictures()

  enum Key: Hashable, Sendable {
    case paint(ChatBackgroundLook, shape: Int)
    case tile(ChatBackgroundLook, scale: CGFloat)
    case grain(isDark: Bool, scale: CGFloat)

    /// Shapes in steps of a fifth, so chats that are almost alike share a picture.
    static func paint(_ look: ChatBackgroundLook, aspect: CGFloat) -> Self {
      .paint(look.paintOnly, shape: Int((log2(min(max(aspect, 0.3), 3)) * 4).rounded()))
    }

    static func square(_ look: ChatBackgroundLook, scale: CGFloat) -> Self {
      look.symbols == .none ? .grain(isDark: look.isDark, scale: scale) : .tile(look, scale: scale)
    }

    func draw() -> CGImage? {
      switch self {
      case let .paint(look, shape):
        ChatBackgroundField.image(look, aspect: pow(2, CGFloat(shape) / 4), length: 2000)
      case let .tile(look, scale): ChatBackgroundTile.image(look, scale: scale)
      case let .grain(isDark, scale): ChatBackgroundTile.grain(isDark: isDark, scale: scale)
      }
    }
  }

  private var pictures: [(key: Key, image: CGImage)] = []
  private var drawing: [Key: Task<CGImage?, Never>] = [:]

  /// Draws what a chat of this size needs before one opens, so the first chat opens with it.
  public func prepare(_ look: ChatBackgroundLook?, size: CGSize, scale: CGFloat) {
    guard let look, size.width > 0, size.height > 0 else { return }
    var keys: [Key] = []
    if look.isSharp { keys.append(.paint(look, aspect: size.width / size.height)) }
    if look.hasTile { keys.append(.square(look, scale: min(max(scale, 1), 2))) }
    for key in keys where ready(key) == nil { Task { _ = await draw(key) } }
  }

  func ready(_ key: Key) -> CGImage? { pictures.first { $0.key == key }?.image }

  func draw(_ key: Key) async -> CGImage? {
    if let ready = ready(key) { return ready }
    if let running = drawing[key] { return await running.value }
    let task = Task.detached(priority: .userInitiated) { key.draw() }
    drawing[key] = task
    let image = await task.value
    drawing[key] = nil
    if let image {
      pictures.removeAll { $0.key == key }
      pictures.append((key, image))
      // The paint and the symbols, and the pair before them: the other appearance, or another pane's shape.
      if pictures.count > 4 { pictures.removeFirst() }
    }
    return image
  }
}
