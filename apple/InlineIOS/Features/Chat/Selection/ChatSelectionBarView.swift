import UIKit

/// Picking messages, in the composer's place: Close, how many are picked, and what to do with them.
/// Same glass, height and margins as the composer and the search bar.
final class ChatSelectionBarView: UIView {
  private enum Metrics {
    static let height: CGFloat = 42
    static let edgeInset: CGFloat = 7
    static let bottomInset: CGFloat = 4
    static let spacing: CGFloat = 8
    static let actionWidth: CGFloat = 48
  }

  var onClose: (() -> Void)?
  var onCopy: (() -> Void)?
  var onForward: (() -> Void)?
  var onDelete: (() -> Void)?

  private let countLabel = UILabel()
  private let copyButton = UIButton(type: .system)
  private let forwardButton = UIButton(type: .system)
  private let deleteButton = UIButton(type: .system)
  private let closeButton = ComposePlusGlassButton(
    systemImage: "xmark", iconColor: .label, accessibilityLabel: String(localized: "Cancel message selection")
  )

  override init(frame: CGRect) {
    super.init(frame: frame)
    translatesAutoresizingMaskIntoConstraints = false
    // One line of fixed height, like the composer's buttons.
    maximumContentSizeCategory = .extraExtraLarge
    setup()
  }

  @available(*, unavailable)
  required init?(coder _: NSCoder) {
    fatalError("init(coder:) has not been implemented")
  }

  func update(count: Int, canCopy: Bool, canDelete: Bool) {
    countLabel.text = String(localized: "\(count) selected")
    copyButton.isEnabled = canCopy
    forwardButton.isEnabled = count > 0
    deleteButton.isEnabled = canDelete
  }

  /// Only the glass takes touches; the gaps leave them to the messages, as the composer does.
  override func hitTest(_ point: CGPoint, with event: UIEvent?) -> UIView? {
    let hit = super.hitTest(point, with: event)
    return hit === self ? nil : hit
  }

  private func setup() {
    let countPill = ChatBarGlass.makePill(height: Metrics.height, isInteractive: false)
    let actionPill = ChatBarGlass.makePill(height: Metrics.height)
    for view in [closeButton, countPill, actionPill] { addSubview(view) }

    countLabel.font = UIFontMetrics(forTextStyle: .body).scaledFont(for: .monospacedDigitSystemFont(ofSize: 17, weight: .regular))
    countLabel.adjustsFontForContentSizeCategory = true
    countLabel.textAlignment = .center
    countLabel.lineBreakMode = .byTruncatingTail
    countLabel.translatesAutoresizingMaskIntoConstraints = false
    countPill.contentView.addSubview(countLabel)

    configure(copyButton, symbol: "square.on.square", label: String(localized: "Copy")) { [weak self] in self?.onCopy?() }
    configure(forwardButton, symbol: "arrowshape.turn.up.right", label: String(localized: "Forward")) { [weak self] in
      self?.onForward?()
    }
    configure(deleteButton, symbol: "trash", label: String(localized: "Delete")) { [weak self] in self?.onDelete?() }
    deleteButton.tintColor = .systemRed
    let actions = UIStackView(arrangedSubviews: [copyButton, forwardButton, deleteButton])
    actions.distribution = .fillEqually
    actions.translatesAutoresizingMaskIntoConstraints = false
    actionPill.contentView.addSubview(actions)

    closeButton.onTap = { [weak self] in self?.onClose?() }

    NSLayoutConstraint.activate([
      closeButton.leadingAnchor.constraint(equalTo: leadingAnchor, constant: Metrics.edgeInset),
      closeButton.topAnchor.constraint(equalTo: topAnchor),
      closeButton.bottomAnchor.constraint(equalTo: bottomAnchor, constant: -Metrics.bottomInset),
      closeButton.widthAnchor.constraint(equalToConstant: Metrics.height),
      closeButton.heightAnchor.constraint(equalToConstant: Metrics.height),

      countPill.leadingAnchor.constraint(equalTo: closeButton.trailingAnchor, constant: Metrics.spacing),
      countPill.topAnchor.constraint(equalTo: closeButton.topAnchor),
      countPill.bottomAnchor.constraint(equalTo: closeButton.bottomAnchor),

      actionPill.leadingAnchor.constraint(equalTo: countPill.trailingAnchor, constant: Metrics.spacing),
      actionPill.trailingAnchor.constraint(equalTo: trailingAnchor, constant: -Metrics.edgeInset),
      actionPill.topAnchor.constraint(equalTo: closeButton.topAnchor),
      actionPill.bottomAnchor.constraint(equalTo: closeButton.bottomAnchor),
      actionPill.widthAnchor.constraint(equalToConstant: Metrics.actionWidth * 3),

      countLabel.leadingAnchor.constraint(equalTo: countPill.contentView.leadingAnchor, constant: 13),
      countLabel.trailingAnchor.constraint(equalTo: countPill.contentView.trailingAnchor, constant: -13),
      countLabel.centerYAnchor.constraint(equalTo: countPill.contentView.centerYAnchor),

      actions.leadingAnchor.constraint(equalTo: actionPill.contentView.leadingAnchor),
      actions.trailingAnchor.constraint(equalTo: actionPill.contentView.trailingAnchor),
      actions.topAnchor.constraint(equalTo: actionPill.contentView.topAnchor),
      actions.bottomAnchor.constraint(equalTo: actionPill.contentView.bottomAnchor),
    ])
  }

  private func configure(_ button: UIButton, symbol: String, label: String, action: @escaping () -> Void) {
    button.setImage(
      UIImage(systemName: symbol, withConfiguration: UIImage.SymbolConfiguration(pointSize: 16, weight: .medium)),
      for: .normal
    )
    button.tintColor = .label
    button.accessibilityLabel = label
    button.isPointerInteractionEnabled = true
    button.addAction(UIAction { _ in action() }, for: .touchUpInside)
  }
}
