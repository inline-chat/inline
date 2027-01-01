import AppKit

final class UnreadSeparatorTableCell: NSView {
  private static let contentHeight: CGFloat = 20
  private static let verticalInset: CGFloat = 11
  static let height: CGFloat = contentHeight + (verticalInset * 2)
  /// Rounded, the bar's ends line up with the composer's outer buttons.
  private static let roundedInset = GlassComposeLayout.sideControls.viewportHorizontalInset
  /// The space beside the column over which the ends go from square to round, so a resize never makes them jump.
  private static let roundingDistance: CGFloat = 10

  /// The empty space on each side of the chat column. At zero the bar runs edge to edge; once the window is wider
  /// than the column it becomes a pill.
  var sideGap: CGFloat = 0 {
    didSet {
      guard sideGap != oldValue else { return }
      updateShape()
    }
  }

  private let contentView = NSView()
  private let label = NSTextField(labelWithString: "")
  private var currentText: String?
  private var showsBackground = true
  private lazy var contentLeading = contentView.leadingAnchor.constraint(equalTo: leadingAnchor)
  private lazy var contentTrailing = contentView.trailingAnchor.constraint(equalTo: trailingAnchor)

  override init(frame: NSRect) {
    super.init(frame: frame)
    setupView()
    updateBackgroundColor()
  }

  @available(*, unavailable)
  required init?(coder: NSCoder) {
    fatalError("init(coder:) has not been implemented")
  }

  override func viewDidChangeEffectiveAppearance() {
    super.viewDidChangeEffectiveAppearance()
    updateBackgroundColor()
  }

  private func setupView() {
    wantsLayer = true
    layer?.backgroundColor = NSColor.clear.cgColor

    contentView.translatesAutoresizingMaskIntoConstraints = false
    contentView.wantsLayer = true
    addSubview(contentView)

    label.translatesAutoresizingMaskIntoConstraints = false
    label.font = .systemFont(ofSize: 12, weight: .regular)
    label.textColor = .secondaryLabelColor
    label.alignment = .center
    label.lineBreakMode = .byTruncatingTail
    contentView.addSubview(label)

    NSLayoutConstraint.activate([
      contentLeading,
      contentTrailing,
      contentView.topAnchor.constraint(equalTo: topAnchor, constant: Self.verticalInset),
      contentView.bottomAnchor.constraint(equalTo: bottomAnchor, constant: -Self.verticalInset),
      contentView.heightAnchor.constraint(equalToConstant: Self.contentHeight),

      label.centerXAnchor.constraint(equalTo: contentView.centerXAnchor),
      label.centerYAnchor.constraint(equalTo: contentView.centerYAnchor),
      label.leadingAnchor.constraint(greaterThanOrEqualTo: contentView.leadingAnchor, constant: 12),
      label.trailingAnchor.constraint(lessThanOrEqualTo: contentView.trailingAnchor, constant: -12),
    ])
  }

  private func updateShape() {
    let rounding = min(1, max(0, sideGap) / Self.roundingDistance)
    contentLeading.constant = Self.roundedInset * rounding
    contentTrailing.constant = -Self.roundedInset * rounding
    contentView.layer?.cornerRadius = Self.contentHeight / 2 * rounding
  }

  private func updateBackgroundColor() {
    guard let layer = contentView.layer else { return }
    guard showsBackground else {
      layer.backgroundColor = NSColor.clear.cgColor
      return
    }

    let isDark = effectiveAppearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
    let color = isDark
      ? NSColor.white.withAlphaComponent(0.08)
      : NSColor.black.withAlphaComponent(0.05)
    layer.backgroundColor = color.cgColor
  }

  func configure(text: String, showsBackground: Bool = true) {
    if self.showsBackground != showsBackground {
      self.showsBackground = showsBackground
      updateBackgroundColor()
    }

    guard currentText != text else { return }
    currentText = text
    label.stringValue = text
  }
}
