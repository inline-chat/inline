import AppKit
import InlineKit
import InlineProtocol
import InlineStickers
import StickerMedia

/// A menu item that runs a closure.
final class StickerMenuItem: NSMenuItem {
  private let run: () -> Void

  init(_ title: String, symbol: String, _ run: @escaping () -> Void) {
    self.run = run
    super.init(title: title, action: #selector(chosen), keyEquivalent: "")
    target = self
    image = NSImage(systemSymbolName: symbol, accessibilityDescription: nil)
  }

  @available(*, unavailable)
  required init(coder _: NSCoder) { fatalError() }

  @objc private func chosen() { run() }
}

/// Reports what the pointer is over. Clicks are handled by gestures, so a press can show a preview.
final class StickerGridView: NSCollectionView {
  var onHover: ((IndexPath?) -> Void)?
  var menuFor: ((IndexPath) -> NSMenu?)?

  override func updateTrackingAreas() {
    super.updateTrackingAreas()
    trackingAreas.filter { $0.owner === self }.forEach(removeTrackingArea)
    addTrackingArea(NSTrackingArea(
      rect: .zero, options: [.mouseEnteredAndExited, .mouseMoved, .activeAlways, .inVisibleRect], owner: self
    ))
  }

  override func mouseMoved(with event: NSEvent) { onHover?(path(for: event)) }
  override func mouseExited(with _: NSEvent) { onHover?(nil) }
  override func menu(for event: NSEvent) -> NSMenu? { path(for: event).flatMap { menuFor?($0) } }

  private func path(for event: NSEvent) -> IndexPath? {
    indexPathForItem(at: convert(event.locationInWindow, from: nil))
  }
}

final class StickerGridItem: NSCollectionViewItem {
  static let identifier = NSUserInterfaceItemIdentifier("StickerGridItem")

  private var cell: StickerGridCell? { view as? StickerGridCell }

  var isMarked: Bool {
    get { cell?.isMarked ?? false }
    set { cell?.isMarked = newValue }
  }

  override func loadView() { view = StickerGridCell(frame: .zero) }

  override func prepareForReuse() {
    super.prepareForReuse()
    cell?.show(nil, press: {})
    isMarked = false
  }

  func show(_ sticker: InlineProtocol.Sticker, press: @escaping () -> Void) { cell?.show(sticker, press: press) }
}

private final class StickerGridCell: NSView {
  private let sticker = StickerView(frame: .zero)
  private var press: () -> Void = {}

  var isMarked = false { didSet { if isMarked != oldValue { needsDisplay = true } } }

  override init(frame: NSRect) {
    super.init(frame: frame)
    wantsLayer = true
    addSubview(sticker)
    setAccessibilityElement(true)
    setAccessibilityRole(.button)
  }

  @available(*, unavailable)
  required init?(coder _: NSCoder) { fatalError() }

  func show(_ value: InlineProtocol.Sticker?, press: @escaping () -> Void) {
    self.press = press
    sticker.show(value.flatMap { StickerAsset($0) })
    setAccessibilityLabel(value?.spokenName)
  }

  override var wantsUpdateLayer: Bool { true }

  override func updateLayer() {
    layer?.cornerRadius = 10
    layer?.cornerCurve = .continuous
    layer?.backgroundColor = isMarked ? NSColor.labelColor.withAlphaComponent(0.08).cgColor : nil
  }

  override func layout() {
    super.layout()
    sticker.frame = bounds.insetBy(dx: 5, dy: 5)
  }

  override func accessibilityPerformPress() -> Bool {
    press()
    return true
  }
}

/// A section's title. A pack's opens it.
final class StickerGridHeader: NSView {
  static let identifier = NSUserInterfaceItemIdentifier("StickerGridHeader")

  private let button = NSButton(title: "", target: nil, action: nil)
  private var inset: CGFloat = 0
  private var press: () -> Void = {}

  override init(frame: NSRect) {
    super.init(frame: frame)
    button.isBordered = false
    button.alignment = .left
    button.font = .systemFont(ofSize: 11, weight: .semibold)
    button.contentTintColor = .secondaryLabelColor
    button.lineBreakMode = .byTruncatingTail
    button.target = self
    button.action = #selector(pressed)
    addSubview(button)
  }

  @available(*, unavailable)
  required init?(coder _: NSCoder) { fatalError() }

  func show(title: String, inset: CGFloat, press: @escaping () -> Void) {
    button.title = title
    button.isHidden = title.isEmpty
    self.inset = inset
    self.press = press
    needsLayout = true
  }

  override func layout() {
    super.layout()
    let height = button.fittingSize.height
    button.frame = NSRect(
      x: inset, y: (bounds.height - height) / 2, width: min(button.fittingSize.width, bounds.width - inset * 2), height: height
    )
  }

  @objc private func pressed() { press() }
}

/// The packs along the bottom, with a button for managing them.
final class StickerPackBar: NSView {
  var onSelect: ((StickerPickerSection.Kind) -> Void)?
  var onManage: (() -> Void)?
  var menuFor: ((Int64) -> NSMenu?)?

  /// The section being looked at.
  var current: StickerPickerSection.Kind? {
    didSet {
      guard current != oldValue else { return }
      for button in buttons { button.isCurrent = button.kind == current }
      if let button = buttons.first(where: \.isCurrent) { button.scrollToVisible(button.bounds.insetBy(dx: -28, dy: 0)) }
    }
  }

  private static let side: CGFloat = 28
  private let separator = NSBox()
  private let scrollView = StickerPackBarScrollView()
  private let strip = FlippedView()
  private let manage = StickerPackButton(kind: nil, title: String(localized: "Manage Stickers"))
  private var buttons: [StickerPackButton] = []
  private var shown: [Contents] = []

  private struct Contents: Equatable {
    let kind: StickerPickerSection.Kind
    let title: String
    let cover: InlineProtocol.Sticker?
  }

  init() {
    super.init(frame: .zero)
    separator.boxType = .separator
    addSubview(separator)
    scrollView.drawsBackground = false
    scrollView.hasHorizontalScroller = false
    scrollView.hasVerticalScroller = false
    scrollView.horizontalScrollElasticity = .allowed
    scrollView.verticalScrollElasticity = .none
    scrollView.documentView = strip
    addSubview(scrollView)
    manage.show(symbol: "plus")
    manage.onPress = { [weak self] in self?.onManage?() }
    addSubview(manage)
  }

  @available(*, unavailable)
  required init?(coder _: NSCoder) { fatalError() }

  override var isFlipped: Bool { true }

  func show(_ sections: [StickerPickerSection]) {
    let next = sections.map { Contents(kind: $0.kind, title: $0.title, cover: $0.cover) }
    guard next != shown else { return }
    shown = next
    buttons.forEach { $0.removeFromSuperview() }
    buttons = next.map { contents in
      let button = StickerPackButton(kind: contents.kind, title: contents.title)
      switch contents.kind {
      case .favorites: button.show(symbol: "star")
      case .recents: button.show(symbol: "clock")
      case .pack, .results: button.show(sticker: contents.cover)
      }
      button.isCurrent = contents.kind == current
      button.onPress = { [weak self] in self?.onSelect?(contents.kind) }
      if case let .pack(id) = contents.kind { button.menuFor = { [weak self] in self?.menuFor?(id) } }
      strip.addSubview(button)
      return button
    }
    needsLayout = true
  }

  override func layout() {
    super.layout()
    separator.frame = NSRect(x: 0, y: 0, width: bounds.width, height: 1)
    let y = (bounds.height - Self.side) / 2
    manage.frame = NSRect(x: bounds.width - Self.side - 8, y: y, width: Self.side, height: Self.side)
    scrollView.frame = NSRect(x: 0, y: 1, width: manage.frame.minX - 4, height: bounds.height - 1)
    var x: CGFloat = 8
    for button in buttons {
      button.frame = NSRect(x: x, y: y - 1, width: Self.side, height: Self.side)
      x += Self.side + 4
    }
    strip.frame = NSRect(x: 0, y: 0, width: max(x + 4, scrollView.frame.width), height: scrollView.frame.height)
  }
}

private final class FlippedView: NSView {
  override var isFlipped: Bool { true }
}

/// Turns an ordinary mouse wheel sideways.
private final class StickerPackBarScrollView: NSScrollView {
  override func scrollWheel(with event: NSEvent) {
    guard !event.hasPreciseScrollingDeltas, event.scrollingDeltaX == 0, let document = documentView else {
      super.scrollWheel(with: event)
      return
    }
    let furthest = max(0, document.frame.width - contentView.bounds.width)
    let x = min(max(0, contentView.bounds.minX - event.scrollingDeltaY * 12), furthest)
    contentView.scroll(to: NSPoint(x: x, y: 0))
    reflectScrolledClipView(contentView)
  }
}

private final class StickerPackButton: NSButton {
  let kind: StickerPickerSection.Kind?
  var onPress: () -> Void = {}
  var menuFor: (() -> NSMenu?)?
  var isCurrent = false { didSet { if isCurrent != oldValue { restyle() } } }

  private let sticker = StickerView(frame: .zero)

  init(kind: StickerPickerSection.Kind?, title: String) {
    self.kind = kind
    super.init(frame: .zero)
    self.title = ""
    isBordered = false
    imagePosition = .imageOnly
    wantsLayer = true
    layer?.cornerRadius = 7
    layer?.cornerCurve = .continuous
    toolTip = title
    setAccessibilityLabel(title)
    target = self
    action = #selector(pressed)
    sticker.playsWhenVisible = false
    restyle()
  }

  @available(*, unavailable)
  required init?(coder _: NSCoder) { fatalError() }

  func show(symbol: String) {
    image = NSImage(systemSymbolName: symbol, accessibilityDescription: nil)?
      .withSymbolConfiguration(.init(pointSize: 13, weight: .medium))
  }

  func show(sticker value: InlineProtocol.Sticker?) {
    addSubview(sticker)
    sticker.show(value.flatMap { StickerAsset($0) })
  }

  override func layout() {
    super.layout()
    sticker.frame = bounds.insetBy(dx: 3, dy: 3)
  }

  override func menu(for _: NSEvent) -> NSMenu? { menuFor?() }

  override func viewDidChangeEffectiveAppearance() {
    super.viewDidChangeEffectiveAppearance()
    restyle()
  }

  private func restyle() {
    contentTintColor = isCurrent ? .labelColor : .secondaryLabelColor
    effectiveAppearance.performAsCurrentDrawingAppearance {
      layer?.backgroundColor = isCurrent ? NSColor.labelColor.withAlphaComponent(0.1).cgColor : nil
    }
    setAccessibilityValue(isCurrent ? String(localized: "selected") : nil)
  }

  @objc private func pressed() { onPress() }
}

/// One sticker, large, over the picker while it is held.
final class StickerPreviewView: NSView {
  private let background = NSVisualEffectView()
  private let sticker = StickerView(frame: .zero)
  private let label = NSTextField(labelWithString: "")

  init() {
    super.init(frame: .zero)
    background.material = .popover
    background.blendingMode = .withinWindow
    background.state = .active
    label.font = .systemFont(ofSize: 24)
    label.alignment = .center
    [background, sticker, label].forEach(addSubview)
  }

  @available(*, unavailable)
  required init?(coder _: NSCoder) { fatalError() }

  override var isFlipped: Bool { true }
  override func hitTest(_: NSPoint) -> NSView? { nil }

  func show(_ value: InlineProtocol.Sticker?) {
    sticker.show(value.flatMap { StickerAsset($0) })
    label.stringValue = value?.emojis.prefix(5).joined(separator: " ") ?? ""
  }

  override func layout() {
    super.layout()
    background.frame = bounds
    let side = min(bounds.width, bounds.height) - 80
    sticker.frame = NSRect(x: (bounds.width - side) / 2, y: (bounds.height - side) / 2 + 12, width: side, height: side)
    label.frame = NSRect(x: 0, y: sticker.frame.minY - 40, width: bounds.width, height: 32)
  }
}
