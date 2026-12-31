import AppKit
import InlineKit
import SwiftUI

class ComposeSendButton: NSView {
  var state = ComposeSendButtonState()
  private let mode: ComposeControlMode
  private let presentation: ComposeControlPresentation
  private let allowsSendSilently: Bool

  var onSend: (() -> Void)?
  var onToggleSendSilently: (() -> Void)?
  /// The agent at work that what is typed could wait for, and sends it that way.
  var findAgentToWaitFor: ((@escaping @MainActor (Int64?) -> Void) -> Void)?
  var onSendAfterTurn: ((Int64) -> Void)?

  // MARK: - Views

  private lazy var view: NSHostingView<ComposeSendButtonSwiftUI> = {
    let sendButton = ComposeSendButtonSwiftUI(
      state: state,
      mode: mode,
      presentation: presentation,
      allowsSendSilently: allowsSendSilently,
      action: { [weak self] in
        self?.onSend?()
      },
      toggleSendSilently: { [weak self] in
        self?.onToggleSendSilently?()
      },
      findAgentToWaitFor: { [weak self] in self?.findAgentToWaitFor?($0) },
      sendAfterTurn: { [weak self] in self?.onSendAfterTurn?($0) }
    )
    let hostingView = NSHostingView(rootView: sendButton)
    hostingView.translatesAutoresizingMaskIntoConstraints = false
    hostingView.setContentHuggingPriority(.required, for: .horizontal)
    hostingView.setContentHuggingPriority(.required, for: .vertical)
    return hostingView
  }()

  // MARK: - Initialization

  init(
    frame: NSRect = .zero,
    mode: ComposeControlMode = .legacy,
    presentation: ComposeControlPresentation = .standard,
    allowsSendSilently: Bool = true,
    onSend: (() -> Void)? = nil,
    onToggleSendSilently: (() -> Void)? = nil
  ) {
    self.mode = mode
    self.presentation = presentation
    self.allowsSendSilently = allowsSendSilently
    self.onSend = onSend
    self.onToggleSendSilently = onToggleSendSilently
    super.init(frame: frame)
    setupView()
  }

  @available(*, unavailable)
  required init?(coder: NSCoder) {
    fatalError("init(coder:) has not been implemented")
  }

  // MARK: - Setup

  private func setupView() {
    // Ensure this view doesn't translate autoresizing masks
    translatesAutoresizingMaskIntoConstraints = false

    // Add the hosting view
    addSubview(view)

    // Set up constraints
    NSLayoutConstraint.activate([
      // Pin hosting view to all edges
      view.leadingAnchor.constraint(equalTo: leadingAnchor),
      view.trailingAnchor.constraint(equalTo: trailingAnchor),
      view.topAnchor.constraint(equalTo: topAnchor),
      view.bottomAnchor.constraint(equalTo: bottomAnchor),

      // Set fixed size for the button container
      widthAnchor.constraint(equalToConstant: presentation.buttonSize(mode: mode)),
      heightAnchor.constraint(equalToConstant: presentation.buttonSize(mode: mode)),
    ])
  }

  // MARK: - Actions

  func updateCanSend(_ canSend: Bool) {
    if Thread.isMainThread {
      self.state.canSend = canSend
    } else {
      DispatchQueue.main.async {
        self.state.canSend = canSend
      }
    }
  }

  func updateSendSilently(_ sendSilently: Bool) {
    if Thread.isMainThread {
      self.state.sendSilently = sendSilently
    } else {
      DispatchQueue.main.async {
        self.state.sendSilently = sendSilently
      }
    }
  }
}

class ComposeSendButtonState: ObservableObject {
  @Published var canSend = false
  @Published var sendSilently = false
  /// The agent the "Send after Claude’s turn" item names.
  @Published var agentAtWork: Int64?
}
