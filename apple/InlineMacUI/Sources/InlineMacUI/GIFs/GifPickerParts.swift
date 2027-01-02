import AppKit
import InlineKit
import InlineUI

final class GifGridItem: NSCollectionViewItem {
  static let identifier = NSUserInterfaceItemIdentifier("GifGridItem")

  private var cell: GifGridCell? { view as? GifGridCell }

  var isMarked: Bool {
    get { cell?.isMarked ?? false }
    set { cell?.isMarked = newValue }
  }

  var isOnScreen: Bool {
    get { cell?.gif.isOnScreen ?? false }
    set { cell?.gif.isOnScreen = newValue }
  }

  override func loadView() { view = GifGridCell(frame: .zero) }

  override func prepareForReuse() {
    super.prepareForReuse()
    cell?.show(nil, press: {})
    isMarked = false
  }

  func show(_ gif: PickableGif, press: @escaping () -> Void) { cell?.show(gif, press: press) }
}

private final class GifGridCell: NSView {
  let gif = GifTileView(frame: .zero)
  private let ring = CALayer()
  private var press: () -> Void = {}

  var isMarked = false { didSet { if isMarked != oldValue { needsDisplay = true } } }

  override init(frame: NSRect) {
    super.init(frame: frame)
    wantsLayer = true
    addSubview(gif)
    ring.cornerRadius = 6
    ring.cornerCurve = .continuous
    ring.zPosition = 1
    layer?.addSublayer(ring)
    setAccessibilityElement(true)
    setAccessibilityRole(.button)
  }

  @available(*, unavailable)
  required init?(coder _: NSCoder) { fatalError() }

  func show(_ value: PickableGif?, press: @escaping () -> Void) {
    self.press = press
    gif.show(value)
    setAccessibilityLabel(value?.spokenName)
  }

  override var wantsUpdateLayer: Bool { true }

  override func updateLayer() {
    CATransaction.begin()
    CATransaction.setDisableActions(true)
    ring.borderColor = NSColor.controlAccentColor.cgColor
    ring.borderWidth = isMarked ? 3 : 0
    CATransaction.commit()
  }

  override func setFrameSize(_ size: NSSize) {
    super.setFrameSize(size)
    gif.frame = bounds
    CATransaction.begin()
    CATransaction.setDisableActions(true)
    ring.frame = bounds
    CATransaction.commit()
  }

  override func accessibilityPerformPress() -> Bool {
    press()
    return true
  }
}

/// A section's title, with a button for the rest of it.
final class GifGridHeader: NSView {
  static let identifier = NSUserInterfaceItemIdentifier("GifGridHeader")

  private let label = NSTextField(labelWithString: "")
  private let button = NSButton(title: "", target: nil, action: nil)
  private var inset: CGFloat = 0
  private var press: () -> Void = {}

  override init(frame: NSRect) {
    super.init(frame: frame)
    label.font = .systemFont(ofSize: 11, weight: .semibold)
    label.textColor = .secondaryLabelColor
    addSubview(label)
    button.isBordered = false
    button.font = .systemFont(ofSize: 11, weight: .medium)
    button.contentTintColor = .controlAccentColor
    button.target = self
    button.action = #selector(pressed)
    addSubview(button)
  }

  @available(*, unavailable)
  required init?(coder _: NSCoder) { fatalError() }

  func show(_ section: GifPickerSection, inset: CGFloat, press: @escaping () -> Void) {
    label.stringValue = section.title
    button.isHidden = section.more == nil
    button.title = section.more?.title ?? ""
    self.inset = inset
    self.press = press
    needsLayout = true
  }

  override func layout() {
    super.layout()
    let isRightToLeft = userInterfaceLayoutDirection == .rightToLeft
    let title = label.fittingSize
    let more = button.fittingSize
    label.frame = NSRect(
      x: isRightToLeft ? bounds.width - inset - title.width : inset, y: (bounds.height - title.height) / 2,
      width: title.width, height: title.height
    )
    button.frame = NSRect(
      x: isRightToLeft ? inset : bounds.width - inset - more.width, y: (bounds.height - more.height) / 2,
      width: more.width, height: more.height
    )
  }

  @objc private func pressed() { press() }
}

/// What there is to say about KLIPY after the GIFs: that it can be turned on, or that it failed.
final class GifPickerNote: NSView {
  var onPress: (() -> Void)?

  private let title = NSTextField(labelWithString: "")
  private let text = NSTextField(wrappingLabelWithString: "")
  private let button = NSButton(title: "", target: nil, action: nil)

  init() {
    super.init(frame: .zero)
    title.font = .systemFont(ofSize: 12, weight: .semibold)
    title.alignment = .center
    text.font = .systemFont(ofSize: 11)
    text.textColor = .secondaryLabelColor
    text.alignment = .center
    text.isSelectable = false
    button.controlSize = .small
    button.target = self
    button.action = #selector(pressed)
    [title, text, button].forEach(addSubview)
  }

  @available(*, unavailable)
  required init?(coder _: NSCoder) { fatalError() }

  override var isFlipped: Bool { true }

  func show(_ note: GifPickerModel.Note?) {
    isHidden = note == nil
    switch note {
    case .offersKlipy:
      title.stringValue = String(localized: "More GIFs from KLIPY")
      text.stringValue = RemoteVideoConsent.klipyExplanation
      button.title = String(localized: "Turn On KLIPY")
    case let .klipyFailed(why):
      title.stringValue = ""
      text.stringValue = why
      button.title = String(localized: "Try Again")
    case nil: break
    }
    title.isHidden = title.stringValue.isEmpty
    needsLayout = true
  }

  private var titleHeight: CGFloat { title.isHidden ? 0 : ceil(title.fittingSize.height) + 4 }

  private func textHeight(_ width: CGFloat) -> CGFloat {
    ceil(text.sizeThatFits(NSSize(width: width - 48, height: 400)).height)
  }

  func height(for width: CGFloat) -> CGFloat {
    isHidden ? 0 : 12 + titleHeight + textHeight(width) + 10 + ceil(button.fittingSize.height) + 16
  }

  override func layout() {
    super.layout()
    title.frame = NSRect(x: 24, y: 12, width: bounds.width - 48, height: titleHeight)
    text.frame = NSRect(x: 24, y: 12 + titleHeight, width: bounds.width - 48, height: textHeight(bounds.width))
    let size = button.fittingSize
    button.frame = NSRect(x: (bounds.width - size.width) / 2, y: text.frame.maxY + 10, width: size.width, height: size.height)
  }

  @objc private func pressed() { onPress?() }
}
