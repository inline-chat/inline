import InlineKit
import InlineMessageLayout
import InlineWebWidget
import UIKit

/// A page an agent made, in its message: the title, a button that opens it full screen, and the page.
/// Configuring it uses only what is there at once (a picture of the page, its measured height);
/// `MessagePageHost` puts the live page in once the row is on screen and the chat rests.
final class RichPageView: UIView {
  let host = WidgetHostView(frame: .zero)
  private let title = MessageTextView()
  private let openButton = UIButton(type: .system)
  private var page: RichLayout.Page?
  private var content: WidgetContent?
  private var message: Message?
  private var isRegistered = false
  /// The live page measured another height, so the message plans again.
  var onHeightChange: (() -> Void)?

  override init(frame: CGRect) {
    super.init(frame: frame)
    title.isAccessibilityElement = true
    title.accessibilityTraits = .header
    openButton.setImage(
      UIImage(
        systemName: "arrow.up.left.and.arrow.down.right",
        withConfiguration: UIImage.SymbolConfiguration(pointSize: 12, weight: .medium)
      ),
      for: .normal
    )
    openButton.accessibilityLabel = String(localized: "Open full screen")
    openButton.addAction(UIAction { [weak self] _ in self?.open() }, for: .touchUpInside)
    host.openTitle = String(localized: "Show all")
    host.onOpen = { [weak self] _ in self?.open() }
    [title, openButton, host].forEach(addSubview)
    accessibilityElements = [title, openButton, host]
  }

  @available(*, unavailable)
  required init?(coder: NSCoder) {
    fatalError("init(coder:) has not been implemented")
  }

  func configure(_ page: RichLayout.Page, content: WidgetContent?, message: Message?, palette: MessageRichView.Palette) {
    if content?.key != self.content?.key { release() }
    self.page = page
    self.content = content
    self.message = message
    title.setLayout(page.title)
    title.accessibilityLabel = page.title.text.string
    openButton.tintColor = palette.secondary
    openButton.isHidden = content == nil
    setNeedsLayout()
    guard let content else { return }
    let pages = MessagePageHost.shared
    pages.updateTheme(for: traitCollection)
    let isOutgoing = message?.out == true
    // The page has dark text on the incoming bubble's color, so in an outgoing one it brings that along.
    let color = ThemeManager.shared.selected.incomingBubbleBackground
    host.pageColor = color
    host.backgroundColor = isOutgoing ? color : .clear
    host.configure(
      content: content,
      snapshot: pages.coordinator.snapshot(for: content, width: page.pageFrame.width),
      contentHeight: MessagePageHost.height(forKey: content.key, hint: content.heightHint).page,
      isClipped: page.isClipped
    )
    register()
  }

  override func layoutSubviews() {
    super.layoutSubviews()
    guard let page else { return }
    title.textFrame = page.titleFrame
    openButton.frame = page.openFrame
    host.frame = page.pageFrame
  }

  override func willMove(toWindow newWindow: UIWindow?) {
    super.willMove(toWindow: newWindow)
    // Take a picture while the page can still draw.
    if newWindow == nil { release() }
  }

  override func didMoveToWindow() {
    super.didMoveToWindow()
    register()
  }

  private func register() {
    guard window != nil, let content, let message else { return }
    isRegistered = true
    MessagePageHost.shared.register(self, content: content, message: message)
  }

  /// Its row goes to another message, or is kept for one.
  func clear() {
    release()
    content = nil
  }

  private func release() {
    guard isRegistered, let content else { return }
    isRegistered = false
    MessagePageHost.shared.unregister(self, key: content.key)
  }

  private func open() {
    guard let content, let message else { return }
    MessagePageHost.shared.openFullScreen(content, message: message, from: self)
  }
}

extension UIView {
  /// Whether something from this view up to `host` opens a menu of its own on a hold. An agent's page
  /// never does, though WebKit is set up for one: a hold there is for the message.
  func hasOwnMenu(below host: UIView) -> Bool {
    var hasMenu = false, view: UIView? = self
    while let current = view, current !== host {
      if current is RichPageView { return false }
      hasMenu = hasMenu || current.interactions.contains { $0 is UIContextMenuInteraction }
      view = current.superview
    }
    return hasMenu
  }
}
