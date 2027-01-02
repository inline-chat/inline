import AppKit
import InlineKit
import InlineMacUI
import InlineProtocol
import InlineUI

/// The pickers behind the composer's emoji button, one at a time.
final class ComposePickerViewController: NSViewController {
  enum Tab: String, CaseIterable {
    case emoji, stickers, gifs

    /// The ones that are turned on, in the order they are shown.
    static var enabled: [Tab] {
      allCases.filter {
        switch $0 {
        case .emoji: true
        case .stickers: ExperimentalFeatureFlags.stickersEnabled
        case .gifs: ExperimentalFeatureFlags.gifsEnabled
        }
      }
    }

    var title: String {
      switch self {
      case .emoji: String(localized: "Emoji")
      case .stickers: String(localized: "Stickers")
      case .gifs: String(localized: "GIFs")
      }
    }
  }

  private static let barHeight: CGFloat = 40
  private static let tabKey = "composePickerTab"

  private let tabs: [Tab]
  private let onEmoji: (String) -> Void
  private let onSticker: (InlineProtocol.Sticker) -> Void
  private let onGif: (PickableGif) -> Void
  private let onOpen: (StickerSheetPage) -> Void
  private let onClose: () -> Void

  private lazy var bar = NSSegmentedControl(
    labels: tabs.map(\.title), trackingMode: .selectOne, target: self, action: #selector(tabChanged)
  )
  private lazy var emoji = EmojiPickerPopover2.makeViewController(
    drawsBackground: false, onSelect: onEmoji, onRequestClose: onClose
  )
  private lazy var stickers: StickerPickerView = {
    let view = StickerPickerView()
    view.onSelect = onSticker
    view.onOpen = onOpen
    view.onClose = onClose
    return view
  }()

  private lazy var gifs: GifPickerView = {
    let view = GifPickerView()
    view.onSelect = onGif
    view.onClose = onClose
    view.onNotice = { $0.show() }
    return view
  }()

  private var shown: NSView?
  private var tab: Tab { tabs[max(bar.selectedSegment, 0)] }

  init(
    tabs: [Tab], onEmoji: @escaping (String) -> Void, onSticker: @escaping (InlineProtocol.Sticker) -> Void,
    onGif: @escaping (PickableGif) -> Void, onOpen: @escaping (StickerSheetPage) -> Void, onClose: @escaping () -> Void
  ) {
    self.tabs = tabs
    self.onEmoji = onEmoji
    self.onSticker = onSticker
    self.onGif = onGif
    self.onOpen = onOpen
    self.onClose = onClose
    super.init(nibName: nil, bundle: nil)
    let picker = EmojiPickerPopover2.preferredContentSize
    preferredContentSize = NSSize(width: picker.width, height: picker.height + Self.barHeight)
  }

  @available(*, unavailable)
  required init?(coder _: NSCoder) { fatalError() }

  override func loadView() {
    // One background for the tabs and either picker.
    let background = NSVisualEffectView(frame: NSRect(origin: .zero, size: preferredContentSize))
    background.material = .popover
    background.blendingMode = .withinWindow
    background.state = .active
    view = background
    bar.segmentDistribution = .fillEqually
    // The picker someone used last is the one they get.
    let last = UserDefaults.standard.string(forKey: Self.tabKey)
    bar.selectedSegment = tabs.firstIndex { $0.rawValue == last } ?? 0
    view.addSubview(bar)
    showTab()
  }

  override func viewDidLayout() {
    super.viewDidLayout()
    let bounds = view.bounds
    bar.frame = NSRect(x: 12, y: bounds.height - Self.barHeight + 4, width: bounds.width - 24, height: 24)
    shown?.frame = NSRect(x: 0, y: 0, width: bounds.width, height: bounds.height - Self.barHeight)
  }

  override func viewDidAppear() {
    super.viewDidAppear()
    focusSearch()
  }

  @objc private func tabChanged() {
    UserDefaults.standard.set(tab.rawValue, forKey: Self.tabKey)
    showTab()
    focusSearch()
  }

  /// The emoji picker does this itself.
  private func focusSearch() {
    switch tab {
    case .emoji: break
    case .stickers: stickers.focusSearch()
    case .gifs: gifs.focusSearch()
    }
  }

  private func showTab() {
    shown?.removeFromSuperview()
    let next: NSView
    switch tab {
    case .emoji:
      if emoji.parent == nil { addChild(emoji) }
      next = emoji.view
      next.translatesAutoresizingMaskIntoConstraints = true
    case .stickers: next = stickers
    case .gifs: next = gifs
    }
    shown = next
    view.addSubview(next)
    view.needsLayout = true
  }
}

extension GifNotice {
  @MainActor
  func show() {
    if isError { ToastCenter.shared.showError(text) } else { ToastCenter.shared.showSuccess(text) }
  }
}

/// Stickers for the emoji that is a draft's whole text, over the composer.
final class ComposeStickerSuggestions: ComposeCompletionMenuView {
  static let height: CGFloat = 80

  private let surface: ComposeCompletionSurfaceView
  private let strip = StickerStripView()
  /// The text the user closed the suggestions on. They come back for another one.
  private var closedText: String?
  private var text = ""

  init(style: ComposeCompletionSurfaceStyle, onSelect: @escaping (InlineProtocol.Sticker) -> Void) {
    surface = ComposeCompletionSurfaceView(style: style, cornerRadius: 16)
    super.init(frame: .zero)
    translatesAutoresizingMaskIntoConstraints = false
    strip.translatesAutoresizingMaskIntoConstraints = false
    strip.onSelect = onSelect
    strip.wantsLayer = true
    strip.layer?.cornerRadius = 16
    strip.layer?.masksToBounds = true
    addSubview(surface)
    addSubview(strip)
    NSLayoutConstraint.activate([surface, strip].flatMap {
      [
        $0.leadingAnchor.constraint(equalTo: leadingAnchor), $0.trailingAnchor.constraint(equalTo: trailingAnchor),
        $0.topAnchor.constraint(equalTo: topAnchor), $0.bottomAnchor.constraint(equalTo: bottomAnchor),
      ]
    } + [heightAnchor.constraint(equalToConstant: Self.height)])
  }

  /// What is offered for a text. Nothing for most, so this is called for every change.
  static func stickers(for text: String) -> [InlineProtocol.Sticker] {
    guard ExperimentalFeatureFlags.stickersEnabled, !text.isEmpty, text.utf8.count <= 64 else { return [] }
    return StickerLibraryStore.shared.shelf.suggestions(forDraft: text)
  }

  func show(_ stickers: [InlineProtocol.Sticker], for text: String) {
    self.text = text
    if closedText != text { closedText = nil }
    guard closedText == nil, !stickers.isEmpty else {
      dismiss()
      return
    }
    strip.show(stickers)
    present()
  }

  func close() {
    closedText = text
    dismiss()
  }
}

/// A composer that also sends the stickers picked in packs opened from its chat's messages.
@MainActor
protocol StickerComposer: NSView {
  var stickerPeer: InlineKit.Peer { get }
  func sendSticker(_ sticker: InlineProtocol.Sticker)
}

@MainActor
enum StickerComposers {
  private static let all = NSHashTable<NSView>.weakObjects()

  static func add(_ composer: some StickerComposer) { all.add(composer) }

  /// The one the user sees with a chat's messages. A chat can be open in several windows.
  static func find(for peer: InlineKit.Peer, in window: NSWindow?) -> (any StickerComposer)? {
    guard let window else { return nil }
    return all.allObjects.lazy.compactMap { $0 as? any StickerComposer }
      .first { $0.window === window && $0.stickerPeer == peer && !$0.isHiddenOrHasHiddenAncestor }
  }
}

extension StickerSheetPresenter {
  /// Opens a pack from a message. A sticker picked there goes to the message's chat, where the user can write.
  static func present(_ page: StickerSheetPage, from message: FullMessage, over window: NSWindow?) {
    let composer = StickerComposers.find(for: message.peerId, in: window)
    present(page, over: window, send: composer.map { composer in { [weak composer] in composer?.sendSticker($0) } })
  }
}
