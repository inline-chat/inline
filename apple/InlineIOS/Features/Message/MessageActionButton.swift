import InlineKit
import struct InlineProtocol.MessageAction
import UIKit

final class MessageActionButton: UIButton {
  private static let pressedScale: CGFloat = 0.96
  private static let pressedAlpha: CGFloat = 0.88

  var messageAction: MessageAction?
  var actionId: String = ""
  let spinner = UIActivityIndicatorView(style: .medium)

  private var outgoing = false
  private var style: MessageActionPresentation.Style = .standard
  /// Set when the viewer lacks the bot grant; the button stays tappable so
  /// the tap can explain why.
  private(set) var disabledReason: String?
  private var usesMinimalPresentation = false
  private var titleFont: UIFont = .systemFont(ofSize: 13, weight: .medium)
  /// Insets without room for a subtitle.
  private var baseContentInsets = UIEdgeInsets(top: 7, left: 14, bottom: 7, right: 14)
  /// Secondary line under the title, in the bottom inset the button adds for it.
  private let detailLabel = UILabel()

  override var isHighlighted: Bool {
    didSet {
      updatePressAppearance(animated: true)
    }
  }

  override var isEnabled: Bool {
    didSet {
      if !isEnabled {
        updatePressAppearance(animated: false)
      }
    }
  }

  override init(frame: CGRect) {
    super.init(frame: frame)

    titleLabel?.font = titleFont
    titleLabel?.lineBreakMode = .byTruncatingTail
    contentEdgeInsets = baseContentInsets

    detailLabel.textAlignment = .center
    detailLabel.lineBreakMode = .byTruncatingTail
    detailLabel.numberOfLines = 1
    detailLabel.isHidden = true
    detailLabel.isAccessibilityElement = false
    addSubview(detailLabel)
    layer.cornerRadius = 10
    layer.borderWidth = 1 / max(traitCollection.displayScale, 1)
    registerForTraitChanges([UITraitDisplayScale.self]) { (button: MessageActionButton, _: UITraitCollection) in
      button.layer.borderWidth = 1 / max(button.traitCollection.displayScale, 1)
    }
    clipsToBounds = true

    spinner.translatesAutoresizingMaskIntoConstraints = false
    spinner.hidesWhenStopped = true
    spinner.transform = CGAffineTransform(scaleX: 0.82, y: 0.82)
    addSubview(spinner)

    NSLayoutConstraint.activate([
      spinner.centerXAnchor.constraint(equalTo: centerXAnchor),
      spinner.centerYAnchor.constraint(equalTo: centerYAnchor),
    ])

    updatePressAppearance(animated: false)
  }

  @available(*, unavailable)
  required init?(coder: NSCoder) {
    fatalError("init(coder:) has not been implemented")
  }

  override func traitCollectionDidChange(_ previousTraitCollection: UITraitCollection?) {
    super.traitCollectionDidChange(previousTraitCollection)
    guard previousTraitCollection?.hasDifferentColorAppearance(comparedTo: traitCollection) == true else { return }
    refreshStyle()
  }

  func configure(action: MessageAction, outgoing: Bool, presentation: MessageActionPresentation? = nil) {
    self.outgoing = outgoing
    style = presentation?.style ?? .standard
    disabledReason = presentation?.disabledReason
      ?? (presentation?.intent == .unavailable ? String(localized: "This action isn’t available") : nil)
    let subtitle = action.displaySubtitle
    detailLabel.text = subtitle
    detailLabel.isHidden = subtitle == nil
    accessibilityHint = disabledReason ?? subtitle
    messageAction = action
    actionId = action.actionID.trimmingCharacters(in: .whitespacesAndNewlines)
    setTitle(action.text, for: .normal)
    applySubtitleLayout()
    refreshStyle()
    setLoading(false)
  }

  /// Taller, borderless, regular-weight style for buttons below a bubble.
  func useMinimalPresentation() {
    usesMinimalPresentation = true
    titleFont = .systemFont(ofSize: 14, weight: .regular)
    titleLabel?.font = titleFont
    baseContentInsets = UIEdgeInsets(top: 9, left: 12, bottom: 9, right: 12)
    applySubtitleLayout()
    layer.cornerRadius = 12
    layer.cornerCurve = .continuous
    layer.borderWidth = 0
    refreshStyle()
  }

  func refreshStyle() {
    let isDark = traitCollection.userInterfaceStyle == .dark
    let baseColor = outgoing ? UIColor.white : (ThemeManager.shared.selected.primaryTextColor ?? .label)
    let styledColor: UIColor = switch style {
    case .primary: .white
    case .destructive: outgoing ? .white : .systemRed
    case .standard: baseColor
    }
    let textColor = disabledReason == nil ? styledColor : styledColor.withAlphaComponent(0.45)
    setTitleColor(textColor, for: .normal)
    setTitleColor(textColor.withAlphaComponent(0.45), for: .disabled)
    detailLabel.textColor = textColor.withAlphaComponent(0.65)

    if style == .primary, disabledReason == nil {
      layer.borderWidth = 0
      backgroundColor = outgoing
        ? UIColor.white.withAlphaComponent(isDark ? 0.28 : 0.24)
        : ThemeManager.shared.selected.accent
      return
    }

    if usesMinimalPresentation {
      layer.borderWidth = 0
      backgroundColor = outgoing
        ? UIColor.white.withAlphaComponent(isDark ? 0.14 : 0.11)
        : textColor.withAlphaComponent(isDark ? 0.11 : 0.06)
      return
    }

    if outgoing {
      backgroundColor = UIColor.white.withAlphaComponent(isDark ? 0.2 : 0.13)
      layer.borderColor = UIColor.white.withAlphaComponent(isDark ? 0.34 : 0.28).cgColor
      return
    }

    backgroundColor = ThemeManager.shared.selected.incomingBubbleBackground.withAlphaComponent(isDark ? 0.88 : 0.75)
    layer.borderColor = UIColor.separator.withAlphaComponent(isDark ? 0.55 : 0.45).cgColor
  }

  /// The subtitle's font and the bottom inset that makes room for it, so the
  /// title and subtitle center together and the intrinsic height includes both.
  private func applySubtitleLayout() {
    let font = UIFont.systemFont(ofSize: max(11, titleFont.pointSize - 2))
    detailLabel.font = font
    var insets = baseContentInsets
    if !detailLabel.isHidden {
      insets.bottom += ceil(font.lineHeight) + 1
    }
    contentEdgeInsets = insets
    setNeedsLayout()
  }

  override func layoutSubviews() {
    super.layoutSubviews()
    guard !detailLabel.isHidden, let titleLabel else { return }
    let insets = contentEdgeInsets
    detailLabel.frame = CGRect(
      x: insets.left,
      y: titleLabel.frame.maxY + 1,
      width: max(0, bounds.width - insets.left - insets.right),
      height: ceil(detailLabel.font.lineHeight)
    )
  }

  func setLoading(_ isLoading: Bool) {
    isEnabled = !isLoading
    titleLabel?.alpha = isLoading ? 0 : 1
    detailLabel.alpha = isLoading ? 0 : 1

    if isLoading {
      spinner.color = outgoing ? .white : ThemeManager.shared.selected.accent
      spinner.startAnimating()
    } else {
      spinner.stopAnimating()
    }
  }

  private func updatePressAppearance(animated: Bool) {
    let isPressed = isEnabled && isHighlighted
    let alpha = isPressed ? Self.pressedAlpha : 1.0
    let transform = isPressed ? CGAffineTransform(scaleX: Self.pressedScale, y: Self.pressedScale) : .identity

    guard animated else {
      self.alpha = alpha
      self.transform = transform
      return
    }

    UIView.animate(
      withDuration: 0.14,
      delay: 0,
      options: [.allowUserInteraction, .beginFromCurrentState, .curveEaseInOut]
    ) {
      self.alpha = alpha
      self.transform = transform
    }
  }
}
