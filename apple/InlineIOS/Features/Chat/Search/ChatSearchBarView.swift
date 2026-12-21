import UIKit

/// Search in the composer's place: the field with its count, older and newer match, and Close.
/// Same glass, height and margins as the composer, so the chat's bottom edge keeps its shape.
final class ChatSearchBarView: UIView {
  private enum Metrics {
    /// The composer capsule's own size and insets inside its view.
    static let height: CGFloat = 42
    static let edgeInset: CGFloat = 7
    static let bottomInset: CGFloat = 4
    static let spacing: CGFloat = 8
    static let stepWidth: CGFloat = 40
  }

  /// What the bar shows; the session sets it whole.
  struct State: Equatable {
    var counter: String?
    var isBusy = false
    var canGoOlder = false
    var canGoNewer = false
  }

  var onQueryChange: ((String) -> Void)?
  var onFocus: (() -> Void)?
  var onOlder: (() -> Void)?
  var onNewer: (() -> Void)?
  var onClose: (() -> Void)?

  var isFieldFocused: Bool { field.isFirstResponder }

  private let field = UITextField()
  private let counterLabel = UILabel()
  private let spinner = UIActivityIndicatorView(style: .medium)
  private let olderButton = UIButton(type: .system)
  private let newerButton = UIButton(type: .system)
  private let closeButton = ComposePlusGlassButton(
    systemImage: "xmark", iconColor: .label, accessibilityLabel: String(localized: "Close Search")
  )
  private var state = State()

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

  func update(_ state: State) {
    guard self.state != state else { return }
    self.state = state
    counterLabel.text = state.counter
    counterLabel.isHidden = state.counter == nil
    if state.isBusy { spinner.startAnimating() } else { spinner.stopAnimating() }
    olderButton.isEnabled = state.canGoOlder
    newerButton.isEnabled = state.canGoNewer
  }

  func focus() {
    field.becomeFirstResponder()
  }

  func unfocus() {
    field.resignFirstResponder()
  }

  #if DEBUG
  func debugType(_ text: String) {
    field.text = text
    queryChanged()
  }
  #endif

  /// Only the glass takes touches; the gaps leave them to the messages, as the composer does.
  override func hitTest(_ point: CGPoint, with event: UIEvent?) -> UIView? {
    let hit = super.hitTest(point, with: event)
    return hit === self ? nil : hit
  }

  // MARK: Keyboard shortcuts (iPad)

  override var keyCommands: [UIKeyCommand]? {
    // Japanese and Chinese input choose a candidate with these keys.
    guard field.markedTextRange == nil else { return nil }
    let commands = [
      UIKeyCommand(input: UIKeyCommand.inputEscape, modifierFlags: [], action: #selector(close)),
      UIKeyCommand(input: UIKeyCommand.inputUpArrow, modifierFlags: [], action: #selector(older)),
      UIKeyCommand(input: UIKeyCommand.inputDownArrow, modifierFlags: [], action: #selector(newer)),
    ]
    // The field takes the arrows for its cursor otherwise.
    for command in commands { command.wantsPriorityOverSystemBehavior = true }
    return commands
  }

  // MARK: Setup

  private func setup() {
    let fieldPill = Self.makePill()
    let stepPill = Self.makePill()
    for view in [fieldPill, stepPill, closeButton] { addSubview(view) }

    let icon = UIImageView(image: UIImage(
      systemName: "magnifyingglass", withConfiguration: UIImage.SymbolConfiguration(pointSize: 15, weight: .medium)
    ))
    icon.tintColor = .secondaryLabel
    icon.isAccessibilityElement = false
    icon.setContentHuggingPriority(.required, for: .horizontal)
    icon.setContentCompressionResistancePriority(.required, for: .horizontal)

    field.placeholder = String(localized: "Search in Chat")
    field.font = .preferredFont(forTextStyle: .body)
    field.adjustsFontForContentSizeCategory = true
    field.returnKeyType = .search
    field.enablesReturnKeyAutomatically = false
    field.autocorrectionType = .no
    field.autocapitalizationType = .none
    field.clearButtonMode = .whileEditing
    field.delegate = self
    field.addTarget(self, action: #selector(queryChanged), for: .editingChanged)
    field.setContentHuggingPriority(.defaultLow, for: .horizontal)
    field.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)

    counterLabel.font = UIFontMetrics(forTextStyle: .subheadline).scaledFont(
      for: .monospacedDigitSystemFont(ofSize: 15, weight: .regular)
    )
    counterLabel.adjustsFontForContentSizeCategory = true
    counterLabel.textColor = .secondaryLabel
    counterLabel.isHidden = true
    counterLabel.setContentHuggingPriority(.required, for: .horizontal)
    counterLabel.setContentCompressionResistancePriority(.required, for: .horizontal)

    spinner.hidesWhenStopped = true
    spinner.setContentHuggingPriority(.required, for: .horizontal)

    let fieldStack = UIStackView(arrangedSubviews: [icon, field, spinner, counterLabel])
    fieldStack.alignment = .center
    fieldStack.spacing = 8
    fieldStack.translatesAutoresizingMaskIntoConstraints = false
    fieldPill.contentView.addSubview(fieldStack)

    configure(olderButton, symbol: "chevron.up", label: String(localized: "Older Match"), action: #selector(older))
    configure(newerButton, symbol: "chevron.down", label: String(localized: "Newer Match"), action: #selector(newer))
    let stepStack = UIStackView(arrangedSubviews: [olderButton, newerButton])
    stepStack.distribution = .fillEqually
    stepStack.translatesAutoresizingMaskIntoConstraints = false
    stepPill.contentView.addSubview(stepStack)

    closeButton.onTap = { [weak self] in self?.close() }

    NSLayoutConstraint.activate([
      fieldPill.leadingAnchor.constraint(equalTo: leadingAnchor, constant: Metrics.edgeInset),
      fieldPill.topAnchor.constraint(equalTo: topAnchor),
      fieldPill.bottomAnchor.constraint(equalTo: bottomAnchor, constant: -Metrics.bottomInset),
      fieldPill.heightAnchor.constraint(equalToConstant: Metrics.height),

      stepPill.leadingAnchor.constraint(equalTo: fieldPill.trailingAnchor, constant: Metrics.spacing),
      stepPill.topAnchor.constraint(equalTo: fieldPill.topAnchor),
      stepPill.bottomAnchor.constraint(equalTo: fieldPill.bottomAnchor),
      stepPill.widthAnchor.constraint(equalToConstant: Metrics.stepWidth * 2),

      closeButton.leadingAnchor.constraint(equalTo: stepPill.trailingAnchor, constant: Metrics.spacing),
      closeButton.trailingAnchor.constraint(equalTo: trailingAnchor, constant: -Metrics.edgeInset),
      closeButton.topAnchor.constraint(equalTo: fieldPill.topAnchor),
      closeButton.bottomAnchor.constraint(equalTo: fieldPill.bottomAnchor),
      closeButton.widthAnchor.constraint(equalToConstant: Metrics.height),

      fieldStack.leadingAnchor.constraint(equalTo: fieldPill.contentView.leadingAnchor, constant: 13),
      fieldStack.trailingAnchor.constraint(equalTo: fieldPill.contentView.trailingAnchor, constant: -12),
      fieldStack.topAnchor.constraint(equalTo: fieldPill.contentView.topAnchor),
      fieldStack.bottomAnchor.constraint(equalTo: fieldPill.contentView.bottomAnchor),
      field.heightAnchor.constraint(equalTo: fieldStack.heightAnchor),

      stepStack.leadingAnchor.constraint(equalTo: stepPill.contentView.leadingAnchor),
      stepStack.trailingAnchor.constraint(equalTo: stepPill.contentView.trailingAnchor),
      stepStack.topAnchor.constraint(equalTo: stepPill.contentView.topAnchor),
      stepStack.bottomAnchor.constraint(equalTo: stepPill.contentView.bottomAnchor),
    ])
  }

  private func configure(_ button: UIButton, symbol: String, label: String, action: Selector) {
    button.setImage(
      UIImage(systemName: symbol, withConfiguration: UIImage.SymbolConfiguration(pointSize: 16, weight: .medium)),
      for: .normal
    )
    button.tintColor = .label
    button.accessibilityLabel = label
    button.isEnabled = false
    button.isPointerInteractionEnabled = true
    button.addTarget(self, action: action, for: .touchUpInside)
  }

  private static func makePill() -> UIVisualEffectView {
    let pill: UIVisualEffectView
    if #available(iOS 26.0, *) {
      let effect = UIGlassEffect(style: .regular)
      effect.isInteractive = true
      pill = UIVisualEffectView(effect: effect)
      pill.cornerConfiguration = .capsule()
    } else {
      pill = UIVisualEffectView(effect: UIBlurEffect(style: .systemThinMaterial))
      pill.layer.cornerRadius = Metrics.height / 2
      pill.layer.cornerCurve = .continuous
      pill.clipsToBounds = true
    }
    pill.translatesAutoresizingMaskIntoConstraints = false
    return pill
  }

  // MARK: Actions

  @objc private func queryChanged() {
    onQueryChange?(field.text ?? "")
  }

  @objc private func older() {
    guard olderButton.isEnabled else { return }
    onOlder?()
  }

  @objc private func newer() {
    guard newerButton.isEnabled else { return }
    onNewer?()
  }

  @objc private func close() {
    onClose?()
  }
}

extension ChatSearchBarView: UITextFieldDelegate {
  func textFieldDidBeginEditing(_: UITextField) {
    onFocus?()
  }

  func textFieldShouldReturn(_ textField: UITextField) -> Bool {
    // The matches are already showing: Search puts the keyboard away to read them.
    textField.resignFirstResponder()
    return true
  }
}
