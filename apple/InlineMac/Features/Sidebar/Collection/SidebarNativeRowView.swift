import AppKit
import InlineKit
import InlineMacUI
import InlineUI
import Observation
import QuartzCore
import SwiftUI

@MainActor
struct SidebarNativeRowConfiguration {
  struct NavigationContextMenuAction {
    let title: String
    let systemImage: String
    let action: () -> Void
  }

  struct InteractionPresentation: Equatable {
    enum DragMode: Equatable {
      case idle
      case lifted
      case dropTarget
    }

    let selected: Bool
    let dragMode: DragMode

    static let idle = Self(selected: false, dragMode: .idle)
  }
  struct Avatar: Equatable {
    let userID: Int64
    let firstName: String?
    let lastName: String?
    let email: String?
    let username: String?
    let stableAvatarIdentity: String?
    let profilePhotoID: Int64?
    let profileStrippedThumb: Data?
    let profilePhotoTransparent: Bool?
    let remoteURL: URL?
    let localURL: URL?

    init(_ descriptor: ChatListUserAvatarDescriptor) {
      userID = descriptor.userID
      firstName = descriptor.firstName
      lastName = descriptor.lastName
      email = descriptor.email
      username = descriptor.username
      stableAvatarIdentity = descriptor.stableAvatarIdentity
      profilePhotoID = descriptor.profilePhotoID
      profileStrippedThumb = descriptor.profileStrippedThumb
      profilePhotoTransparent = descriptor.profilePhotoTransparent
      remoteURL = descriptor.remoteURL
      localURL = descriptor.localURL
    }

    init(_ user: InlineKit.User) {
      userID = user.id
      firstName = user.firstName
      lastName = user.lastName
      email = user.email
      username = user.username
      stableAvatarIdentity = user.stableAvatarIdentity
      profilePhotoID = user.profilePhotoId
      profileStrippedThumb = user.profileStrippedThumb
      profilePhotoTransparent = user.profilePhotoTransparent
      remoteURL = user.getRemoteURL()
      localURL = user.getLocalURL()
    }
  }

  struct Navigation {
    enum IconStyle {
      case standard
      case newThread
    }

    let title: String
    let systemImage: String
    let iconStyle: IconStyle
    let selected: Bool
    let titleDimmed: Bool
    let size: SidebarItemSize
    var indentationLevel = 0
    let prominentUnreadCount: Int
    let otherUnreadCount: Int
    let avatars: [Avatar]
    let accessibilityValue: String
    let contextMenuAction: NavigationContextMenuAction?
    let action: () -> Void
  }

  struct Header {
    enum Style {
      case archive
      case timeline
      case section
      case pinnedSection
      case pinnedSpacer
      case openSeparator
    }

    let title: String
    let style: Style
    let isExpanded: Bool?
    let topSpacing: CGFloat
    let onToggle: (() -> Void)?
    let onCleanUp: (() -> Void)?
    let onCloseAll: (() -> Void)?
    var onMarkAllRead: (() -> Void)? = nil
  }

  struct PinDropGuide {
    let dimsInstruction: Bool
  }

  struct ChatActions {
    let open: () -> Void
    let close: () -> Void
    let persist: () -> Void
    let toggleDisclosure: () -> Void
    let openInNewTab: () -> Void
    let openInNewWindow: () -> Void
    let rename: () -> Void
    let togglePin: () -> Void
    let toggleReadUnread: () -> Void
    var markAllRead: (() -> Void)? = nil
    let toggleArchive: () -> Void
    let folderMenu: () -> SidebarChatFolderMenu?
    /// + on hover: starts a thread nested under this chat.
    var newSubthread: (() -> Void)? = nil
    /// The + tooltip and menu title, e.g. "New Thread with Claude".
    var newSubthreadTitle = "New Thread"
  }

  /// Immutable render input for one native chat row. Collection hierarchy,
  /// persistence, and navigation remain outside the renderer; the row receives
  /// only the values it paints or exposes through its menu/accessibility surface.
  struct ChatPresentation: Equatable {
    let peerID: Peer
    let parentChatID: Int64?
    let folderID: Int64?
    let title: String
    let preview: String
    let unread: Bool
    let unreadCount: Int
    let unreadMark: Bool
    let prominentUnreadDot: Bool
    let activityBadge: ChatListActivityBadge?
    let pinned: Bool
    let archived: Bool
    let identity: ChatListIdentityDescriptor?

    init(_ item: SidebarViewModel.Item) {
      peerID = item.peerId
      parentChatID = item.parentChatId
      folderID = item.folderID
      title = item.title
      preview = item.preview
      unread = item.unread
      unreadCount = item.unreadCount
      unreadMark = item.unreadMark
      prominentUnreadDot = item.prominentUnreadDot
      activityBadge = item.activityBadge
      pinned = item.pinned
      archived = item.archived
      identity = item.identity
    }

    init(
      peerID: Peer,
      parentChatID: Int64? = nil,
      folderID: Int64? = nil,
      title: String,
      preview: String = "",
      unread: Bool = false,
      unreadCount: Int = 0,
      unreadMark: Bool = false,
      prominentUnreadDot: Bool = false,
      activityBadge: ChatListActivityBadge? = nil,
      pinned: Bool = false,
      archived: Bool = false,
      identity: ChatListIdentityDescriptor? = nil
    ) {
      self.peerID = peerID
      self.parentChatID = parentChatID
      self.folderID = folderID
      self.title = title
      self.preview = preview
      self.unread = unread
      self.unreadCount = max(unreadCount, 0)
      self.unreadMark = unreadMark
      self.prominentUnreadDot = prominentUnreadDot
      self.activityBadge = activityBadge
      self.pinned = pinned
      self.archived = archived
      self.identity = identity
    }
  }

  struct Chat {
    let presentation: ChatPresentation
    var selected: Bool
    let titleDimmed: Bool
    let size: SidebarItemSize
    let unreadBadgeStyle: UnreadBadgeStyle
    let showsCloseButton: Bool
    let canCloseFromSidebar: Bool
    let isTemporary: Bool
    let isDropTargeted: Bool
    let forceHoverAppearance: Bool
    let indentationLevel: Int
    let showsIcon: Bool
    let disclosureExpanded: Bool?
    var descendantUnreadCount: Int = 0
    var descendantProminentUnreadCount: Int = 0
    var descendantActivityBadge: ChatListActivityBadge? = nil
    let actions: ChatActions
  }

  struct FolderPresentation: Equatable {
    let title: String
    let emoji: String?
    let childCount: Int
    let unreadCount: Int
    let prominentUnreadCount: Int
    let isPinned: Bool

    init(_ folder: SidebarProjectedFolder) {
      title = folder.title
      emoji = folder.folder.emoji
      childCount = folder.childCount
      unreadCount = folder.unreadCount
      prominentUnreadCount = folder.prominentUnreadCount
      isPinned = folder.folder.isPinned
    }
  }

  struct FolderActions {
    let toggleDisclosure: () -> Void
    let setEmoji: (String) -> Void
    let togglePin: () -> Void
    let rename: () -> Void
    let close: () -> Void
    let ungroup: () -> Void
    let markAllRead: () -> Void
    /// + on hover: starts a new thread in this folder.
    var newThread: (() -> Void)? = nil
  }

  struct Folder {
    let presentation: FolderPresentation
    let titleDimmed: Bool
    let size: SidebarItemSize
    let unreadBadgeStyle: UnreadBadgeStyle
    let disclosureExpanded: Bool
    let isDropTargeted: Bool
    let forceHoverAppearance: Bool
    let actions: FolderActions
  }

  struct EmptyState {
    let title: String
    let systemImage: String
    let actionTitle: String?
    let action: (() -> Void)?
  }

  struct FolderEmpty {
    let size: SidebarItemSize
  }

  enum Content {
    case navigation(Navigation)
    case header(Header)
    case pinDropGuide(PinDropGuide)
    case chat(Chat)
    case folder(Folder)
    case folderEmpty(FolderEmpty)
    case emptyState(EmptyState)
  }

  let rowID: SidebarCollectionRow.ID
  var content: Content
  let animatesChanges: Bool

  func selectingChat(_ selected: Bool?) -> Self {
    guard let selected, case var .chat(chat) = content else { return self }
    chat.selected = selected
    var configuration = self
    configuration.content = .chat(chat)
    return configuration
  }

  var interactionPresentation: InteractionPresentation {
    switch content {
    case let .navigation(value):
      InteractionPresentation(selected: value.selected, dragMode: .idle)
    case let .chat(value):
      InteractionPresentation(
        selected: value.selected,
        dragMode: value.isDropTargeted ? .dropTarget
          : (value.forceHoverAppearance ? .lifted : .idle)
      )
    case let .folder(value):
      InteractionPresentation(
        selected: false,
        dragMode: value.isDropTargeted ? .dropTarget
          : (value.forceHoverAppearance ? .lifted : .idle)
      )
    case .header, .pinDropGuide, .folderEmpty, .emptyState:
      .idle
    }
  }
}

private enum SidebarNativeChatRowMetrics {
  static let closeButtonSize = SidebarChatRowLayout.trailingControlSize
  static let closeTextSpacing: CGFloat = 8
  static let addCloseSpacing: CGFloat = 2
  static let titleFontSize: CGFloat = 13
  static let previewFontSize: CGFloat = 11
  /// Natural single-line heights (16 and 14 for SF), so the title and preview
  /// frames never clip glyphs or overlap each other.
  static let titleLineHeight = lineHeight(NSFont.systemFont(ofSize: titleFontSize))
  static let previewLineHeight = lineHeight(NSFont.systemFont(ofSize: previewFontSize))
  static let titlePreviewSpacing: CGFloat = 1

  private static func lineHeight(_ font: NSFont) -> CGFloat {
    ceil(font.ascender - font.descender + font.leading)
  }
}

private enum SidebarNativeFolderRowMetrics {
  static let accessoryHitSize: CGFloat = 28
}

/// A narrow SwiftUI rendering leaf inside an AppKit-owned row. The hosting
/// boundary never participates in input or accessibility; AppKit continues to
/// own reuse, geometry, hit testing, menus, gestures, and semantic actions.
@MainActor
private final class SidebarNativeHostedVisualView: NSHostingView<AnyView> {
  convenience init() {
    self.init(rootView: AnyView(EmptyView()))
  }

  required init(rootView: AnyView) {
    super.init(rootView: rootView)
    sizingOptions = []
    wantsLayer = true
    clipsToBounds = true
    setAccessibilityElement(false)
    setAccessibilityHidden(true)
  }

  @available(*, unavailable)
  required init?(coder: NSCoder) {
    fatalError("init(coder:) has not been implemented")
  }

  func configure<Content: View>(@ViewBuilder content: () -> Content) {
    rootView = AnyView(content().allowsHitTesting(false).accessibilityHidden(true))
  }

  override func prepareForReuse() {
    super.prepareForReuse()
    rootView = AnyView(EmptyView())
  }

  override func hitTest(_: NSPoint) -> NSView? {
    nil
  }
}

/// Native renderer mounted inside the existing reusable collection item. It
/// owns only presentation and input; semantic identity and collection state
/// remain in `SidebarCollectionBodyController`.
@MainActor
final class SidebarNativeRowView: NSView {
  private enum ContentKind {
    case navigation
    case header
    case pinDropGuide
    case chat
    case folder
    case folderEmpty
    case emptyState
  }

  private var contentView: SidebarNativeContentView?
  private var contentKind: ContentKind?
  private(set) var representedRowID: SidebarCollectionRow.ID?
  private var isLayoutVisible = true
  private var isHovered = false
  private var suppressesNextConfigurationAnimations = false

  override var isFlipped: Bool { true }

  override init(frame frameRect: NSRect) {
    super.init(frame: frameRect)
    wantsLayer = true
    clipsToBounds = true
  }

  @available(*, unavailable)
  required init?(coder: NSCoder) {
    fatalError("init(coder:) has not been implemented")
  }

  func configure(_ configuration: SidebarNativeRowConfiguration) {
    representedRowID = configuration.rowID
    let animatesChanges = configuration.animatesChanges
      && !suppressesNextConfigurationAnimations
    let configuredContentView: SidebarNativeContentView

    switch configuration.content {
    case let .navigation(value):
      guard let view = contentView(for: .navigation) as? SidebarNativeNavigationRowView else {
        assertionFailure("Unexpected native navigation row view")
        return
      }
      configuredContentView = view
      view.allowsAnimations = animatesChanges
      view.setInteractionPresentation(configuration.interactionPresentation)
      view.configure(value)
    case let .header(value):
      guard let view = contentView(for: .header) as? SidebarNativeHeaderRowView else {
        assertionFailure("Unexpected native header row view")
        return
      }
      configuredContentView = view
      view.allowsAnimations = animatesChanges
      view.setInteractionPresentation(configuration.interactionPresentation)
      view.configure(value)
    case let .pinDropGuide(value):
      guard let view = contentView(for: .pinDropGuide) as? SidebarNativePinDropGuideRowView else {
        assertionFailure("Unexpected native pin-drop-guide row view")
        return
      }
      configuredContentView = view
      view.allowsAnimations = animatesChanges
      view.setInteractionPresentation(configuration.interactionPresentation)
      view.configure(value)
    case let .chat(value):
      guard let view = contentView(for: .chat) as? SidebarNativeChatRowView else {
        assertionFailure("Unexpected native chat row view")
        return
      }
      configuredContentView = view
      view.allowsAnimations = animatesChanges
      view.setInteractionPresentation(configuration.interactionPresentation)
      view.configure(value)
    case let .folder(value):
      guard let view = contentView(for: .folder) as? SidebarNativeFolderRowView else {
        assertionFailure("Unexpected native folder row view")
        return
      }
      configuredContentView = view
      view.allowsAnimations = animatesChanges
      view.setInteractionPresentation(configuration.interactionPresentation)
      view.configure(value)
    case let .folderEmpty(value):
      guard let view = contentView(for: .folderEmpty) as? SidebarNativeFolderEmptyRowView else {
        assertionFailure("Unexpected native folder-empty row view")
        return
      }
      configuredContentView = view
      view.allowsAnimations = animatesChanges
      view.setInteractionPresentation(configuration.interactionPresentation)
      view.configure(value)
    case let .emptyState(value):
      guard let view = contentView(for: .emptyState) as? SidebarNativeEmptyStateRowView else {
        assertionFailure("Unexpected native empty-state row view")
        return
      }
      configuredContentView = view
      view.allowsAnimations = animatesChanges
      view.setInteractionPresentation(configuration.interactionPresentation)
      view.configure(value)
    }

    configuredContentView.setLayoutVisibility(isLayoutVisible)
    configuredContentView.setHovered(isLayoutVisible && isHovered)
    updateClipping(for: configuration.interactionPresentation)
    suppressesNextConfigurationAnimations = false
    needsLayout = true
  }

  func setLayoutVisibility(_ isVisible: Bool) {
    isLayoutVisible = isVisible
    contentView?.setLayoutVisibility(isVisible)
    contentView?.setHovered(isVisible && isHovered)
  }

  /// The collection projects its one semantic hover target into each row.
  func setHovered(_ hovered: Bool) {
    guard isHovered != hovered else { return }
    isHovered = hovered
    contentView?.setHovered(isLayoutVisible && hovered)
  }

  /// One explicit mechanics seam for collection-owned selection and drag
  /// presentation. Rows retain their local press and accessory lifecycle.
  func setInteractionPresentation(
    _ presentation: SidebarNativeRowConfiguration.InteractionPresentation
  ) {
    contentView?.setInteractionPresentation(presentation)
    updateClipping(for: presentation)
  }

  /// Interactive glass flexes past its bounds when pressed, so the row and its
  /// collection item stop clipping while they show the active glass surface.
  private func updateClipping(
    for presentation: SidebarNativeRowConfiguration.InteractionPresentation
  ) {
    var clips = true
    if #available(macOS 27.0, *) {
      clips = !presentation.selected || AppSettings.shared.sidebarActiveRowStyle != .glass
    }
    clipsToBounds = clips
    superview?.clipsToBounds = clips
  }

  func blocksReorder(at point: NSPoint) -> Bool {
    guard isLayoutVisible, let contentView else { return true }
    return contentView.blocksReorder(at: contentView.convert(point, from: self))
  }

  func setSelectionHandlers(
    click: ((NSEvent.ModifierFlags) -> Bool)?,
    contextMenu: (() -> NSMenu?)?
  ) {
    (contentView as? SidebarNativeInteractiveContentView)?.primaryClickHandler = click
    (contentView as? SidebarNativeInteractiveContentView)?.selectionContextMenu = contextMenu
  }

  override func prepareForReuse() {
    super.prepareForReuse()
    representedRowID = nil
    isLayoutVisible = false
    isHovered = false
    suppressesNextConfigurationAnimations = true
    updateClipping(for: .idle)
    // Reuse is the hot scrolling path. Keep the same-kind native subtree and
    // its narrow SwiftUI visual hosts attached to the window; the next
    // configuration overwrites every semantic value. Removing this subtree on
    // every dequeue forces NSHostingView/AttributeGraph teardown and rebuild.
    contentView?.setLayoutVisibility(false)
    setAccessibilityHidden(true)
  }

  override func layout() {
    super.layout()
    contentView?.frame = bounds
  }

  override func hitTest(_ point: NSPoint) -> NSView? {
    guard isLayoutVisible else { return nil }
    return super.hitTest(point)
  }

  private func contentView(for kind: ContentKind) -> SidebarNativeContentView {
    if contentKind == kind, let contentView {
      return contentView
    }

    contentView?.prepareForReuse()
    contentView?.removeFromSuperview()

    let next: SidebarNativeContentView = switch kind {
    case .navigation:
      SidebarNativeNavigationRowView()
    case .header:
      SidebarNativeHeaderRowView()
    case .pinDropGuide:
      SidebarNativePinDropGuideRowView()
    case .chat:
      SidebarNativeChatRowView()
    case .folder:
      SidebarNativeFolderRowView()
    case .folderEmpty:
      SidebarNativeFolderEmptyRowView()
    case .emptyState:
      SidebarNativeEmptyStateRowView()
    }
    next.frame = bounds
    next.autoresizingMask = [.width, .height]
    addSubview(next)
    next.setHovered(isLayoutVisible && isHovered)
    contentView = next
    contentKind = kind
    setAccessibilityHidden(false)
    return next
  }
}

@MainActor
private class SidebarNativeContentView: NSView {
  private(set) var isLayoutVisible = true
  private(set) var interactionPresentation = SidebarNativeRowConfiguration
    .InteractionPresentation.idle
  var allowsAnimations = true

  override var isFlipped: Bool { true }

  override init(frame frameRect: NSRect) {
    super.init(frame: frameRect)
    setAccessibilityElement(true)
    setAccessibilityRole(.group)
  }

  @available(*, unavailable)
  required init?(coder: NSCoder) {
    fatalError("init(coder:) has not been implemented")
  }

  override func prepareForReuse() {
    super.prepareForReuse()
    setInteractionPresentation(.idle)
    setLayoutVisibility(false)
  }

  func setLayoutVisibility(_ isVisible: Bool) {
    isLayoutVisible = isVisible
    setAccessibilityHidden(!isVisible)
  }

  func setInteractionPresentation(
    _ presentation: SidebarNativeRowConfiguration.InteractionPresentation
  ) {
    interactionPresentation = presentation
  }

  func setHovered(_: Bool) {}
  func blocksReorder(at _: NSPoint) -> Bool { false }

  override func hitTest(_ point: NSPoint) -> NSView? {
    guard isLayoutVisible else { return nil }
    return super.hitTest(point)
  }
}

@MainActor
private class SidebarNativeInteractiveContentView: SidebarNativeContentView {
  enum InteractionTarget: Equatable {
    case primary
    case accessory(Int)
  }

  var primaryAction: (() -> Void)?
  var primaryClickHandler: ((NSEvent.ModifierFlags) -> Bool)?
  var selectionContextMenu: (() -> NSMenu?)?
  var doubleClickAction: (() -> Void)?
  private var mouseDownPoint: NSPoint?
  private var mouseDownModifiers: NSEvent.ModifierFlags = []
  private var capturedInteractionTarget: InteractionTarget?
  private(set) var isHovered = false
  private(set) var pressedInteractionTarget: InteractionTarget?

  var isPrimaryPressed: Bool {
    pressedInteractionTarget == .primary
  }

  var hasHoverPresentation: Bool {
    isHovered || interactionPresentation.dragMode != .idle
  }

  var hasSelectedPresentation: Bool {
    interactionPresentation.selected || isPrimaryPressed
  }

  override func setInteractionPresentation(
    _ presentation: SidebarNativeRowConfiguration.InteractionPresentation
  ) {
    guard interactionPresentation != presentation else { return }
    super.setInteractionPresentation(presentation)
    hoverDidChange()
    pressDidChange()
    interactionPresentationDidChange()
  }

  override func viewWillMove(toWindow newWindow: NSWindow?) {
    if newWindow == nil {
      cancelPointerInteraction()
    }
    super.viewWillMove(toWindow: newWindow)
  }

  override func mouseDown(with event: NSEvent) {
    guard isLayoutVisible, event.type == .leftMouseDown else {
      super.mouseDown(with: event)
      return
    }
    window?.makeFirstResponder(self)
    let point = convert(event.locationInWindow, from: nil)
    mouseDownPoint = point
    mouseDownModifiers = event.modifierFlags
    capturedInteractionTarget = interactionTarget(at: point)
    setPressedInteractionTarget(capturedInteractionTarget)

    // Open on press, like Mail and Finder select. Waiting for mouse-up adds the
    // hold time (~15 ms tap-to-click, ~100 ms physical) to every chat switch.
    // A drag that follows still reorders; accessory buttons keep mouse-up.
    if capturedInteractionTarget == .primary, event.clickCount == 1 {
      if primaryClickHandler?(event.modifierFlags) == true { return }
      primaryAction?()
    }
  }

  override func mouseDragged(with event: NSEvent) {
    guard let mouseDownPoint else { return }
    let point = convert(event.locationInWindow, from: nil)
    if hypot(point.x - mouseDownPoint.x, point.y - mouseDownPoint.y)
      >= SidebarReorderConstants.dragActivationDistance {
      setPressedInteractionTarget(nil)
    }
  }

  override func mouseUp(with event: NSEvent) {
    defer {
      mouseDownPoint = nil
      capturedInteractionTarget = nil
      setPressedInteractionTarget(nil)
    }
    let point = convert(event.locationInWindow, from: nil)
    guard let capturedInteractionTarget,
          pressedInteractionTarget == capturedInteractionTarget,
          isLayoutVisible,
          bounds.contains(point),
          interactionTarget(at: point) == capturedInteractionTarget
    else { return }

    switch capturedInteractionTarget {
    case .primary:
      // The press already opened the chat; only the double click is left.
      if event.clickCount >= 2, !mouseDownModifiers.contains(.command),
         !mouseDownModifiers.contains(.shift) {
        doubleClickAction?()
      }
    case .accessory:
      performAccessoryAction(capturedInteractionTarget)
    }
  }

  override func acceptsFirstMouse(for _: NSEvent?) -> Bool {
    true
  }

  override var acceptsFirstResponder: Bool {
    primaryAction != nil
  }

  override func accessibilityPerformPress() -> Bool {
    guard isLayoutVisible, let primaryAction else { return false }
    primaryAction()
    return true
  }

  override func keyDown(with event: NSEvent) {
    if event.keyCode == 36 || event.keyCode == 49 {
      primaryAction?()
      return
    }
    super.keyDown(with: event)
  }

  override func setLayoutVisibility(_ isVisible: Bool) {
    super.setLayoutVisibility(isVisible)
    if !isVisible {
      cancelPointerInteraction()
    }
  }

  func interactionTarget(at _: NSPoint) -> InteractionTarget {
    .primary
  }

  func performAccessoryAction(_: InteractionTarget) {}
  func hoverDidChange() {}
  func pressDidChange() {}
  func interactionPresentationDidChange() {}

  override func hitTest(_ point: NSPoint) -> NSView? {
    guard isLayoutVisible, let hitView = super.hitTest(point) else { return nil }
    // Native controls own their clicks; visual leaves belong to the row.
    if hitView is NSControl { return hitView }
    // Interactive glass reacts only to events it receives. Unhandled events
    // continue up the responder chain, so the row still owns the click.
    let isGlassHit = sequence(first: hitView, next: \.superview)
      .contains { $0 is SidebarNativeRowBackgroundView }
    return isGlassHit ? hitView : self
  }

  private func cancelPointerInteraction() {
    mouseDownPoint = nil
    capturedInteractionTarget = nil
    setPressedInteractionTarget(nil)
    setHovered(false)
  }

  override func setHovered(_ hovered: Bool) {
    let hovered = isLayoutVisible && hovered
    guard isHovered != hovered else { return }
    isHovered = hovered
    hoverDidChange()
  }

  private func setPressedInteractionTarget(_ target: InteractionTarget?) {
    guard pressedInteractionTarget != target else { return }
    pressedInteractionTarget = target
    pressDidChange()
    interactionPresentationDidChange()
  }
}

@MainActor
private final class SidebarNativeNavigationRowView: SidebarNativeInteractiveContentView {
  private let rowBackground = SidebarNativeRowBackgroundView()
  private let iconView = SidebarNativeHostedVisualView()
  private let titleField = SidebarNativeTextField()
  private let otherUnreadField = SidebarNativeTextField()
  private let prominentBadge = SidebarNativeUnreadBadgeView()
  private var avatarViews: [SidebarNativeIdentityView] = []
  private var configuration: SidebarNativeRowConfiguration.Navigation?

  override init(frame frameRect: NSRect) {
    super.init(frame: frameRect)
    wantsLayer = true
    addSubview(rowBackground)
    addSubview(iconView)
    addSubview(titleField)
    addSubview(otherUnreadField)
    addSubview(prominentBadge)
    titleField.font = .systemFont(ofSize: 13)
    otherUnreadField.font = .monospacedDigitSystemFont(ofSize: 11, weight: .medium)
    otherUnreadField.textColor = .tertiaryLabelColor
    otherUnreadField.alignment = .right
    setAccessibilityRole(.button)
  }

  @available(*, unavailable)
  required init?(coder: NSCoder) {
    fatalError("init(coder:) has not been implemented")
  }

  func configure(_ configuration: SidebarNativeRowConfiguration.Navigation) {
    self.configuration = configuration
    primaryAction = configuration.action
    doubleClickAction = nil
    titleField.stringValue = configuration.title
    titleField.textColor = configuration.titleDimmed ? .secondaryLabelColor : .labelColor
    otherUnreadField.stringValue = configuration.otherUnreadCount > 0
      ? String(configuration.otherUnreadCount)
      : ""
    prominentBadge.configure(
      unreadCount: configuration.prominentUnreadCount,
      hasUnreadMark: false,
      prominent: true,
      style: .numbered,
      animatesChanges: allowsAnimations
    )
    prominentBadge.setPlacementVisible(true, animated: allowsAnimations)
    iconView.configure {
      SidebarActionRowIcon(
        systemImage: configuration.systemImage,
        size: configuration.size,
        weight: configuration.iconStyle == .newThread ? .regular : .medium
      )
    }
    toolTip = configuration.iconStyle == .newThread ? String(localized: "New Thread") : configuration.title
    configureAvatars(configuration.avatars)
    setAccessibilityLabel(configuration.title)
    setAccessibilityValue(configuration.accessibilityValue)
    setAccessibilitySelected(interactionPresentation.selected)
    updateBackground()
    needsLayout = true
  }

  override func layout() {
    super.layout()
    guard let configuration else { return }
    let painted = bounds.insetBy(dx: 8, dy: SidebarCollectionRow.itemVisualEdgeInset)
    rowBackground.frame = painted

    let iconSize = configuration.size.iconSize
    let indentation = CGFloat(configuration.indentationLevel) * (iconSize + 8)
    var leading = painted.minX + Theme.sidebarItemInnerSpacing + indentation
    iconView.frame = CGRect(
      x: leading,
      y: painted.midY - iconSize / 2,
      width: iconSize,
      height: iconSize
    )
    leading = iconView.frame.maxX + 8
    var trailing = painted.maxX - Theme.sidebarItemOuterSpacing

    for view in avatarViews.reversed() {
      trailing -= 14
      view.frame = CGRect(x: trailing, y: painted.midY - 10, width: 20, height: 20)
    }
    if !avatarViews.isEmpty {
      trailing -= 6
    }

    if configuration.prominentUnreadCount > 0 {
      let width = prominentBadge.fittingWidth
      prominentBadge.frame = CGRect(
        x: trailing - width,
        y: painted.midY - 8,
        width: width,
        height: 16
      )
      trailing = prominentBadge.frame.minX - 6
    }

    if configuration.otherUnreadCount > 0 {
      let width = ceil(otherUnreadField.intrinsicContentSize.width)
      otherUnreadField.frame = CGRect(
        x: trailing - width,
        y: painted.midY - 8,
        width: width,
        height: 16
      )
      trailing = otherUnreadField.frame.minX - 6
    }

    titleField.frame = CGRect(
      x: leading,
      y: painted.midY - 9,
      width: max(trailing - leading, 0),
      height: 18
    )
  }

  override func hoverDidChange() {
    updateBackground()
  }

  override func pressDidChange() {
    updateBackground()
  }

  override func interactionPresentationDidChange() {
    setAccessibilitySelected(interactionPresentation.selected)
  }

  override func menu(for _: NSEvent) -> NSMenu? {
    guard let action = configuration?.contextMenuAction else { return nil }
    let menu = NSMenu()
    menu.addItem(SidebarNativeMenuItem(
      title: action.title,
      systemImage: action.systemImage,
      action: action.action
    ))
    return menu
  }

  override func prepareForReuse() {
    super.prepareForReuse()
    configuration = nil
    primaryAction = nil
    iconView.prepareForReuse()
    prominentBadge.prepareForReuse()
    avatarViews.forEach {
      $0.prepareForReuse()
      $0.removeFromSuperview()
    }
    avatarViews.removeAll()
  }

  private func configureAvatars(_ avatars: [SidebarNativeRowConfiguration.Avatar]) {
    while avatarViews.count > avatars.count {
      avatarViews.removeLast().removeFromSuperview()
    }
    while avatarViews.count < avatars.count {
      let view = SidebarNativeIdentityView()
      addSubview(view)
      avatarViews.append(view)
    }
    for (view, avatar) in zip(avatarViews, avatars) {
      view.configure(user: avatar, size: 20)
    }
  }

  private func updateBackground() {
    guard configuration != nil else { return }
    rowBackground.update(
      selected: hasSelectedPresentation,
      hovered: hasHoverPresentation
    )
  }
}

@MainActor
private final class SidebarNativeHeaderDisclosureButton: NSButton {
  var actionHandler: (() -> Void)?

  override init(frame frameRect: NSRect) {
    super.init(frame: frameRect)
    isBordered = false
    title = ""
    imagePosition = .noImage
    focusRingType = .none
    target = self
    action = #selector(performDisclosure)
    setAccessibilityElement(false)
    setAccessibilityHidden(true)
  }

  @available(*, unavailable)
  required init?(coder: NSCoder) {
    fatalError("init(coder:) has not been implemented")
  }

  override func acceptsFirstMouse(for _: NSEvent?) -> Bool {
    true
  }

  @objc private func performDisclosure() {
    actionHandler?()
  }
}

@MainActor
private final class SidebarNativeHeaderRowView: SidebarNativeInteractiveContentView {
  private let titleField = SidebarNativeTextField()
  private let separatorView = NSBox()
  private let chevronView = SidebarNativeHostedVisualView()
  private let cleanupView = SidebarNativeHostedVisualView()
  private let disclosureButton = SidebarNativeHeaderDisclosureButton()
  private var configuration: SidebarNativeRowConfiguration.Header?
  private var displayedIsExpanded: Bool?

  override init(frame frameRect: NSRect) {
    super.init(frame: frameRect)
    addSubview(disclosureButton)
    addSubview(separatorView)
    addSubview(titleField)
    addSubview(cleanupView)
    addSubview(chevronView)
    titleField.textColor = .secondaryLabelColor
    separatorView.boxType = .separator
    separatorView.alphaValue = SidebarSectionHeaderMetrics.openSeparatorOpacity
    separatorView.setAccessibilityElement(false)
    separatorView.setAccessibilityHidden(true)
    cleanupView.configure { SidebarSectionCleanupIcon() }
    cleanupView.toolTip = String(localized: "Open Chats Cleanup")
    setAccessibilityRole(.group)
  }

  @available(*, unavailable)
  required init?(coder: NSCoder) {
    fatalError("init(coder:) has not been implemented")
  }

  func configure(_ configuration: SidebarNativeRowConfiguration.Header) {
    self.configuration = configuration
    displayedIsExpanded = configuration.isExpanded
    titleField.stringValue = configuration.title
    titleField.font = .systemFont(ofSize: 11, weight: .semibold)
    titleField.textColor = .secondaryLabelColor
    titleField.alphaValue = switch configuration.style {
    case .section, .pinnedSection, .timeline:
      SidebarSectionHeaderMetrics.sectionTitleOpacity
    case .archive, .pinnedSpacer, .openSeparator:
      1
    }
    cleanupView.configure { SidebarSectionCleanupIcon() }
    let isDisclosureSection = configuration.style == .section
      || configuration.style == .pinnedSection
    let isPinnedSpacer = configuration.style == .pinnedSpacer
    let isOpenSeparator = configuration.style == .openSeparator
    if isDisclosureSection {
      let toggle: () -> Void = { [weak self] in
        self?.performDisclosureToggle()
      }
      primaryAction = toggle
      disclosureButton.actionHandler = toggle
    } else if isOpenSeparator {
      primaryAction = { [weak self] in self?.showCleanupMenu() }
      disclosureButton.actionHandler = nil
    } else {
      primaryAction = nil
      disclosureButton.actionHandler = nil
    }
    disclosureButton.isEnabled = isDisclosureSection
    doubleClickAction = nil
    titleField.isHidden = isOpenSeparator || isPinnedSpacer
    separatorView.isHidden = !isOpenSeparator
    chevronView.isHidden = !isDisclosureSection
    cleanupView.isHidden = !isOpenSeparator
      || configuration.onCleanUp == nil
      || configuration.onCloseAll == nil
    if isOpenSeparator {
      updateOpenSeparatorLayout(animated: false)
    }
    configureChevron()
    updateControlPresentation(animated: false)
    if isDisclosureSection || isOpenSeparator {
      setAccessibilityRole(.button)
    } else if #available(macOS 26, *) {
      setAccessibilityRole(.headingRole)
    } else {
      setAccessibilityRole(.group)
    }
    updateDisclosureAccessibility()
    if configuration.onCleanUp != nil, configuration.onCloseAll != nil {
      setAccessibilityCustomActions([
        NSAccessibilityCustomAction(name: "Open Chats Cleanup") { [weak self] in
          self?.showCleanupMenu()
          return self != nil
        },
      ])
    } else {
      setAccessibilityCustomActions([])
    }
    needsLayout = true
  }

  override func setLayoutVisibility(_ isVisible: Bool) {
    super.setLayoutVisibility(isVisible)
    setAccessibilityHidden(!isVisible || configuration?.style == .pinnedSpacer)
  }

  override func layout() {
    super.layout()
    guard let configuration else { return }
    let top = configuration.topSpacing
    switch configuration.style {
    case .archive:
      titleField.frame = CGRect(
        x: Theme.sidebarItemOuterSpacing,
        y: max(bounds.height - 20, 0),
        width: max(bounds.width - Theme.sidebarItemOuterSpacing * 2, 0),
        height: 16
      )
    case .timeline:
      let timelineTop = top + SidebarCollectionRow.timelineHeaderAdditionalTopSpacing
      let contentHeight = max(
        bounds.height
          - timelineTop,
        0
      )
      let titleHeight = min(16, contentHeight)
      titleField.frame = CGRect(
        x: Theme.sidebarItemInnerSpacing + 8,
        y: timelineTop + (contentHeight - titleHeight) / 2,
        width: max(bounds.width - Theme.sidebarItemInnerSpacing - 15, 0),
        height: titleHeight
      )
    case .section, .pinnedSection:
      let contentHeight = max(bounds.height - top, 0)
      let centerY = top + contentHeight / 2
      let controlSize = SidebarSectionHeaderMetrics.controlSize
      let controlHeight: CGFloat = configuration.style == .pinnedSection ? 16 : controlSize
      let controlsY = centerY - controlHeight / 2
      let titleHeight = min(16, contentHeight)
      chevronView.frame = CGRect(
        x: bounds.width - SidebarSectionHeaderMetrics.trailingInset - controlSize,
        y: controlsY,
        width: controlSize,
        height: controlHeight
      )
      cleanupView.frame = CGRect(
        x: chevronView.frame.minX - controlSize,
        y: controlsY,
        width: controlSize,
        height: controlHeight
      )
      let titleTrailing = cleanupView.isHidden
        ? chevronView.frame.minX
        : cleanupView.frame.minX
      titleField.frame = CGRect(
        x: SidebarSectionHeaderMetrics.leadingInset,
        y: centerY - titleHeight / 2,
        width: max(titleTrailing - SidebarSectionHeaderMetrics.leadingInset, 0),
        height: titleHeight
      )
      disclosureButton.frame = bounds
      separatorView.frame = .zero
    case .pinnedSpacer:
      titleField.frame = .zero
      separatorView.frame = .zero
      chevronView.frame = .zero
      cleanupView.frame = .zero
      disclosureButton.frame = .zero
    case .openSeparator:
      updateOpenSeparatorLayout(animated: false)
      titleField.frame = .zero
      chevronView.frame = .zero
      disclosureButton.frame = .zero
    }
  }

  override func hoverDidChange() {
    updateControlPresentation(animated: true)
    updateOpenSeparatorLayout(animated: true)
  }

  override func keyDown(with event: NSEvent) {
    guard let configuration else {
      super.keyDown(with: event)
      return
    }
    if configuration.style == .openSeparator,
       event.keyCode == 36 || event.keyCode == 49 {
      showCleanupMenu()
      return
    }
    guard configuration.style == .section || configuration.style == .pinnedSection else {
      super.keyDown(with: event)
      return
    }
    if event.keyCode == 123, displayedIsExpanded == true {
      performDisclosureToggle()
      return
    }
    if event.keyCode == 124, displayedIsExpanded == false {
      performDisclosureToggle()
      return
    }
    super.keyDown(with: event)
  }

  override func prepareForReuse() {
    super.prepareForReuse()
    configuration = nil
    displayedIsExpanded = nil
    primaryAction = nil
    disclosureButton.actionHandler = nil
    disclosureButton.isEnabled = false
    separatorView.frame = .zero
    chevronView.prepareForReuse()
    cleanupView.prepareForReuse()
  }

  override func interactionTarget(at point: NSPoint) -> InteractionTarget {
    if cleanupAcceptsInteraction, cleanupView.frame.contains(point) {
      return .accessory(0)
    }
    return .primary
  }

  override func hitTest(_ point: NSPoint) -> NSView? {
    guard isLayoutVisible, super.hitTest(point) != nil else { return nil }
    guard let configuration else { return self }
    if configuration.style == .pinnedSpacer { return nil }
    if configuration.style == .openSeparator {
      guard cleanupAcceptsInteraction, cleanupView.frame.contains(point) else { return nil }
      return self
    }
    guard configuration.style == .section || configuration.style == .pinnedSection else {
      return self
    }
    if cleanupAcceptsInteraction, cleanupView.frame.contains(point) {
      return self
    }
    // A real NSButton owns the physical disclosure click. The surrounding
    // row keeps hover and accessibility semantics, while AppKit's control
    // tracking guarantees a mouse-up remains actionable after collection
    // reuse or a stationary-pointer collapse/expand cycle.
    return disclosureButton
  }

  private var cleanupAcceptsInteraction: Bool {
    cleanupView.isHidden == false && cleanupView.alphaValue > 0.01
  }

  override func performAccessoryAction(_ target: InteractionTarget) {
    guard target == .accessory(0) else { return }
    showCleanupMenu()
  }

  private func updateControlPresentation(animated: Bool) {
    guard let configuration else { return }
    let isDisclosureSection = configuration.style == .section
      || configuration.style == .pinnedSection
    guard isDisclosureSection || configuration.style == .openSeparator else { return }
    let chevronOpacity: CGFloat = isDisclosureSection
      ? (displayedIsExpanded == true && !isHovered ? 0 : 1)
      : 0
    let cleanupOpacity: CGFloat = isHovered ? 1 : 0
    guard animated,
          allowsAnimations,
          !NSWorkspace.shared.accessibilityDisplayShouldReduceMotion
    else {
      chevronView.alphaValue = chevronOpacity
      cleanupView.alphaValue = cleanupOpacity
      return
    }
    NSAnimationContext.runAnimationGroup { context in
      context.duration = 0.1
      chevronView.animator().alphaValue = chevronOpacity
      cleanupView.animator().alphaValue = cleanupOpacity
    }
  }

  private func updateOpenSeparatorLayout(animated: Bool) {
    guard let configuration, configuration.style == .openSeparator else { return }
    let contentHeight = max(bounds.height - configuration.topSpacing, 0)
    let centerY = configuration.topSpacing + contentHeight / 2
    let controlSize = SidebarSectionHeaderMetrics.controlSize
    cleanupView.frame = CGRect(
      x: bounds.width - SidebarSectionHeaderMetrics.trailingInset - controlSize,
      y: configuration.topSpacing,
      width: controlSize,
      height: contentHeight
    )
    let separatorTrailing = if isHovered && cleanupView.isHidden == false {
      cleanupView.frame.minX - SidebarSectionHeaderMetrics.openSeparatorControlSpacing
    } else {
      bounds.width - SidebarSectionHeaderMetrics.trailingInset
    }
    let separatorFrame = CGRect(
      x: SidebarSectionHeaderMetrics.leadingInset,
      y: centerY,
      width: max(separatorTrailing - SidebarSectionHeaderMetrics.leadingInset, 0),
      height: 1
    )
    guard animated,
          allowsAnimations,
          !NSWorkspace.shared.accessibilityDisplayShouldReduceMotion
    else {
      separatorView.frame = separatorFrame
      return
    }
    NSAnimationContext.runAnimationGroup { context in
      context.duration = 0.1
      separatorView.animator().frame = separatorFrame
    }
  }

  private func performDisclosureToggle() {
    guard let configuration,
          configuration.style == .section || configuration.style == .pinnedSection,
          let displayedIsExpanded
    else { return }
    self.displayedIsExpanded = !displayedIsExpanded
    configureChevron()
    updateControlPresentation(animated: false)
    updateDisclosureAccessibility()
    configuration.onToggle?()
  }

  private func configureChevron() {
    chevronView.configure {
      SidebarSectionChevronIcon(
        isExpanded: displayedIsExpanded == true,
        animates: allowsAnimations
          && !NSWorkspace.shared.accessibilityDisplayShouldReduceMotion,
        height: configuration?.style == .pinnedSection
          ? 16
          : SidebarSectionHeaderMetrics.controlSize
      )
    }
  }

  private func updateDisclosureAccessibility() {
    guard let configuration else { return }
    if configuration.style == .pinnedSpacer {
      setAccessibilityLabel("")
      setAccessibilityValue(nil)
      return
    }
    if configuration.style == .openSeparator {
      setAccessibilityLabel(String(localized: "Open Chats Cleanup"))
      setAccessibilityValue(nil)
      return
    }
    guard let displayedIsExpanded else {
      setAccessibilityLabel(configuration.title)
      setAccessibilityValue(nil)
      return
    }
    setAccessibilityLabel(displayedIsExpanded
      ? String(localized: "Collapse \(configuration.title)")
      : String(localized: "Expand \(configuration.title)"))
    setAccessibilityValue(displayedIsExpanded ? "Expanded" : "Collapsed")
  }

  private func showCleanupMenu() {
    guard let configuration,
          let onCleanUp = configuration.onCleanUp,
          let onCloseAll = configuration.onCloseAll
    else { return }
    let menu = NSMenu(title: String(localized: "Open Chats Cleanup"))
    if let onMarkAllRead = configuration.onMarkAllRead {
      menu.addItem(SidebarNativeMenuItem(
        title: String(localized: "Mark All as Read"),
        systemImage: "checkmark.message",
        action: onMarkAllRead
      ))
      menu.addItem(.separator())
    }
    menu.addItem(SidebarNativeMenuItem(
      title: String(localized: "Cleanup…"),
      subtitle: String(localized: "Closes inactive chats; deletes empty folders"),
      systemImage: "eraser.line.dashed",
      action: onCleanUp
    ))
    menu.addItem(.separator())
    menu.addItem(SidebarNativeMenuItem(
      title: String(localized: "Close All"),
      systemImage: "xmark.circle",
      action: onCloseAll
    ))
    menu.popUp(
      positioning: nil,
      at: NSPoint(x: cleanupView.frame.minX, y: cleanupView.frame.maxY),
      in: self
    )
  }
}

@MainActor
private final class SidebarNativePinDropGuideRowView: SidebarNativeContentView {
  private let hostedView = SidebarNativeHostedVisualView()

  override init(frame frameRect: NSRect) {
    super.init(frame: frameRect)
    addSubview(hostedView)
    setAccessibilityLabel(String(localized: "Move here to pin"))
  }

  @available(*, unavailable)
  required init?(coder: NSCoder) {
    fatalError("init(coder:) has not been implemented")
  }

  func configure(_ configuration: SidebarNativeRowConfiguration.PinDropGuide) {
    hostedView.configure {
      SidebarCollectionPinDropGuideView(
        dimsInstruction: configuration.dimsInstruction
      )
    }
    needsLayout = true
  }

  override func layout() {
    super.layout()
    hostedView.frame = bounds
  }

  override func prepareForReuse() {
    super.prepareForReuse()
    hostedView.prepareForReuse()
  }
}

@MainActor
private final class SidebarNativeEmptyStateRowView: SidebarNativeContentView {
  private let iconView = SidebarNativeImageView()
  private let titleField = SidebarNativeTextField()
  private let actionButton = SidebarNativeTextButton()
  private var configuration: SidebarNativeRowConfiguration.EmptyState?

  override init(frame frameRect: NSRect) {
    super.init(frame: frameRect)
    addSubview(iconView)
    addSubview(titleField)
    addSubview(actionButton)
    titleField.font = .systemFont(ofSize: 12)
    titleField.textColor = .tertiaryLabelColor
    titleField.alignment = .center
    iconView.contentTintColor = .tertiaryLabelColor
    actionButton.actionHandler = { [weak self] in self?.configuration?.action?() }
  }

  @available(*, unavailable)
  required init?(coder: NSCoder) {
    fatalError("init(coder:) has not been implemented")
  }

  func configure(_ configuration: SidebarNativeRowConfiguration.EmptyState) {
    self.configuration = configuration
    iconView.image = NSImage(
      systemSymbolName: configuration.systemImage,
      accessibilityDescription: nil
    )?.withSymbolConfiguration(.init(pointSize: 16, weight: .regular))
    titleField.stringValue = configuration.title
    actionButton.title = configuration.actionTitle ?? ""
    actionButton.isHidden = configuration.actionTitle == nil || configuration.action == nil
    setAccessibilityLabel(configuration.title)
    needsLayout = true
  }

  override func layout() {
    super.layout()
    let totalHeight: CGFloat = actionButton.isHidden ? 41 : 73
    var y = max((bounds.height - totalHeight) / 2, 0)
    iconView.frame = CGRect(x: bounds.midX - 10, y: y, width: 20, height: 20)
    y += 27
    titleField.frame = CGRect(x: 16, y: y, width: max(bounds.width - 32, 0), height: 16)
    if !actionButton.isHidden {
      y += 24
      let width = min(max(actionButton.intrinsicContentSize.width + 20, 70), bounds.width - 32)
      actionButton.frame = CGRect(x: bounds.midX - width / 2, y: y, width: width, height: 24)
    }
  }
}

@MainActor
private final class SidebarNativeTextButton: NSButton {
  var actionHandler: (() -> Void)?

  override init(frame frameRect: NSRect) {
    super.init(frame: frameRect)
    bezelStyle = .roundRect
    controlSize = .small
    font = .systemFont(ofSize: 12)
    target = self
    action = #selector(performAction)
  }

  @available(*, unavailable)
  required init?(coder: NSCoder) {
    fatalError("init(coder:) has not been implemented")
  }

  @objc private func performAction() {
    actionHandler?()
  }
}

/// Single-line sidebar label that fades its overflowing edge instead of
/// drawing an ellipsis, so more of the text stays readable.
@MainActor
private final class SidebarNativeTextField: NSTextField {
  private static let fadeWidth: CGFloat = 24
  /// Extra room past an RTL line's measured width, so cell padding never clips its start.
  private static let rtlOverflowSlack: CGFloat = 16

  private let fadeMask = CAGradientLayer()
  /// Cached per string and font; measuring on every frame change is wasted work.
  private var measuredText: (width: CGFloat, isRTL: Bool)?
  private var restingAlignment: NSTextAlignment?

  override class var cellClass: AnyClass? {
    get { SidebarNativeTextFieldCell.self }
    set {}
  }

  override init(frame frameRect: NSRect) {
    super.init(frame: frameRect)
    wantsLayer = true
    isEditable = false
    isSelectable = false
    isBordered = false
    drawsBackground = false
    lineBreakMode = .byClipping
    maximumNumberOfLines = 1
    cell?.usesSingleLineMode = true
    fadeMask.startPoint = CGPoint(x: 0, y: 0.5)
    fadeMask.endPoint = CGPoint(x: 1, y: 0.5)
    setAccessibilityElement(false)
    setAccessibilityHidden(true)
  }

  @available(*, unavailable)
  required init?(coder: NSCoder) {
    fatalError("init(coder:) has not been implemented")
  }

  override var stringValue: String {
    didSet {
      guard stringValue != oldValue else { return }
      invalidateMeasuredText()
    }
  }

  override var attributedStringValue: NSAttributedString {
    didSet { invalidateMeasuredText() }
  }

  override var font: NSFont? {
    didSet { invalidateMeasuredText() }
  }

  override func setFrameSize(_ newSize: NSSize) {
    super.setFrameSize(newSize)
    updateFadeMask()
  }

  override func hitTest(_: NSPoint) -> NSView? {
    nil
  }

  private func invalidateMeasuredText() {
    measuredText = nil
    updateFadeMask()
  }

  private func updateFadeMask() {
    guard let layer else { return }
    let width = bounds.width
    let measured = measuredText ?? {
      // AppKit takes a line's direction from its first strong letter; that
      // decides which end of an overflowing line is its start.
      let text = stringValue
      let value = (
        width: ceil(intrinsicContentSize.width),
        isRTL: BlockContentDirection.tally(text.unicodeScalars.prefix(64)).firstStrongIsRTL ?? false
      )
      measuredText = value
      return value
    }()
    let truncates = width > 0 && measured.width > width + 0.5
    // A clipped line always shows its left part; a right-to-left line starts
    // on the right, so shift it until its start meets the trailing edge.
    let leadingOverflow = truncates && measured.isRTL
      ? measured.width - width + Self.rtlOverflowSlack
      : 0
    if let cell = cell as? SidebarNativeTextFieldCell, cell.leadingOverflow != leadingOverflow {
      cell.leadingOverflow = leadingOverflow
      // Right alignment pins the line's start to the trailing edge, whatever padding the cell adds.
      if leadingOverflow > 0 {
        if restingAlignment == nil { restingAlignment = alignment }
        alignment = .right
      } else if let restingAlignment {
        alignment = restingAlignment
        self.restingAlignment = nil
      }
      needsDisplay = true
    }
    CATransaction.begin()
    CATransaction.setDisableActions(true)
    defer { CATransaction.commit() }
    guard truncates else {
      if layer.mask != nil { layer.mask = nil }
      return
    }
    let fade = min(Self.fadeWidth, width / 2) / width
    let opaque = NSColor.black.cgColor
    let clear = NSColor.clear.cgColor
    if measured.isRTL {
      fadeMask.colors = [clear, opaque, opaque]
      fadeMask.locations = [0, NSNumber(value: Double(fade)), 1]
    } else {
      fadeMask.colors = [opaque, opaque, clear]
      fadeMask.locations = [0, NSNumber(value: Double(1 - fade)), 1]
    }
    fadeMask.frame = layer.bounds
    if layer.mask !== fadeMask { layer.mask = fadeMask }
  }
}

private final class SidebarNativeTextFieldCell: NSTextFieldCell {
  /// How far the drawing rect extends past the left edge for an overflowing right-to-left line.
  var leadingOverflow: CGFloat = 0

  override func drawingRect(forBounds rect: NSRect) -> NSRect {
    var rect = super.drawingRect(forBounds: rect)
    guard leadingOverflow > 0 else { return rect }
    rect.origin.x -= leadingOverflow
    rect.size.width += leadingOverflow
    return rect
  }
}

@MainActor
private final class SidebarNativeImageView: NSImageView {
  override init(frame frameRect: NSRect) {
    super.init(frame: frameRect)
    setAccessibilityElement(false)
    setAccessibilityHidden(true)
  }

  @available(*, unavailable)
  required init?(coder: NSCoder) {
    fatalError("init(coder:) has not been implemented")
  }

  override func hitTest(_: NSPoint) -> NSView? {
    nil
  }
}

@MainActor
final class SidebarNativeMenuItem: NSMenuItem {
  private let actionHandler: () -> Void

  init(
    title: String,
    subtitle: String? = nil,
    systemImage: String,
    action: @escaping () -> Void
  ) {
    actionHandler = action
    super.init(title: title, action: #selector(performAction), keyEquivalent: "")
    target = self
    if let subtitle {
      self.subtitle = subtitle
    }
    image = NSImage(systemSymbolName: systemImage, accessibilityDescription: nil)
  }

  @available(*, unavailable)
  required init(coder: NSCoder) {
    fatalError("init(coder:) has not been implemented")
  }

  @objc private func performAction() {
    actionHandler()
  }
}

/// The painted surface behind a row. Unselected rows stay a plain layer; the
/// glass view is created only when a row first shows the glass active style, so
/// scrolling never pays for it.
@MainActor
private final class SidebarNativeRowBackgroundView: NSView {
  private var glassView: NSView?

  override init(frame frameRect: NSRect) {
    super.init(frame: frameRect)
    wantsLayer = true
    layer?.cornerRadius = Theme.sidebarItemRadius
    layer?.cornerCurve = .continuous
    setAccessibilityElement(false)
    setAccessibilityHidden(true)
  }

  @available(*, unavailable)
  required init?(coder: NSCoder) {
    fatalError("init(coder:) has not been implemented")
  }

  func update(selected: Bool, hovered: Bool, dropTargeted: Bool = false) {
    let isActive = selected && !dropTargeted
    let style = AppSettings.shared.sidebarActiveRowStyle
    let usesGlass = isActive && style == .glass
    if usesGlass, glassView == nil {
      installGlassView()
    }
    glassView?.isHidden = !usesGlass

    SidebarNativeLayerUpdates.setBackgroundColor(
      usesGlass ? nil : SidebarNativeColors.rowBackground(
        selected: selected,
        hovered: hovered,
        dropTargeted: dropTargeted,
        activeStyle: style,
        appearance: effectiveAppearance
      ).cgColor,
      on: layer
    )
    let isSolid = isActive && style == .solid
    layer?.borderWidth = isSolid ? 0.5 : 0
    layer?.borderColor = isSolid
      ? SidebarNativeColors.activeRowBorder(appearance: effectiveAppearance).cgColor
      : nil
  }

  override func hitTest(_ point: NSPoint) -> NSView? {
    guard #available(macOS 27.0, *), glassView?.isHidden == false else { return nil }
    return super.hitTest(point)
  }

  private func installGlassView() {
    let view: NSView
    if #available(macOS 26.0, *) {
      let glass = NSGlassEffectView()
      glass.style = .regular
      glass.cornerRadius = Theme.sidebarItemRadius
      if #available(macOS 27.0, *) { glass.effectIsInteractive = true }
      glass.contentView = NSView()
      view = glass
    } else {
      let material = NSVisualEffectView()
      material.material = .popover
      material.blendingMode = .withinWindow
      material.state = .active
      material.wantsLayer = true
      material.layer?.cornerRadius = Theme.sidebarItemRadius
      material.layer?.cornerCurve = .continuous
      material.layer?.masksToBounds = true
      view = material
    }
    view.frame = bounds
    view.autoresizingMask = [.width, .height]
    addSubview(view)
    glassView = view
  }
}

private enum SidebarNativeColors {
  static func activeRowBorder(appearance: NSAppearance) -> NSColor {
    appearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
      ? NSColor.white.withAlphaComponent(0.06)
      : NSColor.black.withAlphaComponent(0.05)
  }

  static func rowBackground(
    selected: Bool,
    hovered: Bool,
    dropTargeted: Bool = false,
    activeStyle: SidebarActiveRowStyle,
    appearance: NSAppearance
  ) -> NSColor {
    let isDark = appearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
    if dropTargeted {
      return Theme.accentColor.withAlphaComponent(isDark ? 0.24 : 0.16)
    }
    if selected {
      if activeStyle == .solid {
        return isDark
          ? NSColor.white.withAlphaComponent(0.16)
          : NSColor.white.withAlphaComponent(0.85)
      }
      return isDark
        ? NSColor.white.withAlphaComponent(0.10)
        : NSColor.black.withAlphaComponent(0.07)
    }
    if hovered {
      return isDark
        ? NSColor.white.withAlphaComponent(0.06)
        : NSColor.black.withAlphaComponent(0.05)
    }
    return .clear
  }
}

private enum SidebarNativeLayerUpdates {
  private static let disabledActions: [String: CAAction] = [
    "backgroundColor": NSNull(),
    "bounds": NSNull(),
    "cornerRadius": NSNull(),
    "opacity": NSNull(),
    "path": NSNull(),
    "position": NSNull(),
    "transform": NSNull(),
  ]

  static func disableImplicitAnimations(on layer: CALayer?) {
    layer?.actions = disabledActions
  }

  static func setBackgroundColor(_ color: CGColor?, on layer: CALayer?) {
    CATransaction.begin()
    CATransaction.setDisableActions(true)
    layer?.backgroundColor = color
    CATransaction.commit()
  }
}

@MainActor
private final class SidebarNativeFolderRowView: SidebarNativeInteractiveContentView {
  private let rowBackground = SidebarNativeRowBackgroundView()
  private let disclosureView = SidebarNativeHostedVisualView()
  private let folderIconView = SidebarNativeHostedVisualView()
  private let titleField = SidebarNativeTextField()
  private let unreadBadge = SidebarNativeUnreadBadgeView()
  private let newThreadButton = SidebarNativeCloseButton()
  private var configuration: SidebarNativeRowConfiguration.Folder?
  private var displayedExpanded = true
  private var emojiPopover: NSPopover?

  override init(frame frameRect: NSRect) {
    super.init(frame: frameRect)
    wantsLayer = true
    addSubview(rowBackground)
    addSubview(disclosureView)
    addSubview(folderIconView)
    addSubview(titleField)
    addSubview(unreadBadge)
    addSubview(newThreadButton)
    titleField.font = .systemFont(ofSize: 13)
    newThreadButton.configureSidebarPlus(
      label: String(localized: "New Thread in Folder"),
      target: self,
      action: #selector(newThreadButtonPressed)
    )
    newThreadButton.toolTip = String(localized: "New thread in this folder")
    setAccessibilityRole(.button)
  }

  @available(*, unavailable)
  required init?(coder: NSCoder) {
    fatalError("init(coder:) has not been implemented")
  }

  func configure(_ configuration: SidebarNativeRowConfiguration.Folder) {
    self.configuration = configuration
    displayedExpanded = configuration.disclosureExpanded
    primaryAction = { [weak self] in self?.performDisclosureToggle() }
    titleField.stringValue = configuration.presentation.title
    titleField.textColor = configuration.titleDimmed ? .secondaryLabelColor : .labelColor
    configureUnreadBadge()
    configureFolderIcon()
    configureDisclosureVisual()
    updateBackground()
    updateNewThreadButton()
    updateAccessibility()
    needsLayout = true
  }

  override func layout() {
    super.layout()
    guard let configuration else { return }
    let painted = bounds.insetBy(dx: 8, dy: SidebarCollectionRow.itemVisualEdgeInset)
    rowBackground.frame = painted
    let buttonSize = SidebarNativeChatRowMetrics.closeButtonSize
    newThreadButton.frame = CGRect(
      x: painted.maxX - Theme.sidebarItemOuterSpacing - buttonSize,
      y: painted.midY - buttonSize / 2,
      width: buttonSize,
      height: buttonSize
    )

    disclosureView.frame = disclosureHitRect(in: painted)

    var leading = painted.minX + Theme.sidebarItemInnerSpacing
    let iconSize = configuration.size.iconSize
    folderIconView.frame = CGRect(
      x: leading,
      y: painted.midY - iconSize / 2,
      width: iconSize,
      height: iconSize
    )
    leading = folderIconView.frame.maxX + 8

    var trailing = painted.maxX - Theme.sidebarItemOuterSpacing
    if showsNewThreadControl {
      trailing = newThreadButton.frame.minX - SidebarNativeChatRowMetrics.closeTextSpacing
    }
    if unreadBadge.occupiesLayout, configuration.unreadBadgeStyle == .dot {
      unreadBadge.frame = SidebarChatRowLayout.unreadDotFrame(in: painted)
      if !showsNewThreadControl {
        trailing = unreadBadge.frame.minX - SidebarChatRowLayout.unreadDotTextSpacing
      }
    } else if unreadBadge.occupiesLayout {
      let width = unreadBadge.fittingWidth
      unreadBadge.frame = CGRect(
        x: trailing - width,
        y: painted.midY - 8,
        width: width,
        height: 16
      )
      trailing = unreadBadge.frame.minX - 8
    }
    titleField.frame = CGRect(
      x: leading,
      y: painted.midY - 9,
      width: max(trailing - leading, 0),
      height: 18
    )
  }

  override func hoverDidChange() {
    updateBackground()
    updateNewThreadButton()
    needsLayout = true
  }

  override func pressDidChange() {
    updateBackground()
  }

  @objc private func newThreadButtonPressed() {
    configuration?.actions.newThread?()
  }

  private var showsNewThreadControl: Bool {
    configuration?.actions.newThread != nil && hasHoverPresentation
  }

  private func updateNewThreadButton() {
    newThreadButton.isHidden = !showsNewThreadControl
    // + takes the dot's place, as on chat rows.
    unreadBadge.setObscured(
      showsNewThreadControl && configuration?.unreadBadgeStyle == .dot,
      animated: false
    )
  }

  override func blocksReorder(at point: NSPoint) -> Bool {
    if showsNewThreadControl, newThreadButton.frame.contains(point) {
      return true
    }
    return interactionTarget(at: point) == .accessory(1)
  }

  override func keyDown(with event: NSEvent) {
    guard configuration != nil else {
      super.keyDown(with: event)
      return
    }
    if event.keyCode == 123, displayedExpanded {
      performDisclosureToggle()
      return
    }
    if event.keyCode == 124, !displayedExpanded {
      performDisclosureToggle()
      return
    }
    super.keyDown(with: event)
  }

  override func menu(for _: NSEvent) -> NSMenu? {
    guard let configuration else { return nil }
    let menu = NSMenu()
    if let newThread = configuration.actions.newThread {
      menu.addItem(SidebarNativeMenuItem(
        title: String(localized: "New Thread in Folder"),
        systemImage: "square.and.pencil",
        action: newThread
      ))
      menu.addItem(.separator())
    }
    menu.addItem(SidebarNativeMenuItem(
      title: configuration.presentation.isPinned ? String(localized: "Unpin") : String(localized: "Pin"),
      systemImage: configuration.presentation.isPinned ? "pin.slash.fill" : "pin.fill",
      action: configuration.actions.togglePin
    ))
    menu.addItem(SidebarNativeMenuItem(
      title: String(localized: "Rename Folder…"),
      systemImage: "pencil",
      action: configuration.actions.rename
    ))
    menu.addItem(SidebarNativeMenuItem(
      title: String(localized: "Change Emoji…"),
      systemImage: "face.smiling"
    ) { [weak self] in
      DispatchQueue.main.async {
        self?.showEmojiPicker()
      }
    })
    menu.addItem(.separator())
    menu.addItem(SidebarNativeMenuItem(
      title: String(localized: "Mark All Read"),
      systemImage: "checkmark.message.fill",
      action: configuration.actions.markAllRead
    ))
    menu.addItem(.separator())
    if configuration.presentation.childCount == 0 {
      menu.addItem(SidebarNativeMenuItem(
        title: String(localized: "Delete Folder"),
        systemImage: "trash",
        action: configuration.actions.ungroup
      ))
      return menu
    }
    menu.addItem(SidebarNativeMenuItem(
      title: String(localized: "Ungroup (Keep Chats)"),
      systemImage: "folder.badge.minus",
      action: configuration.actions.ungroup
    ))
    menu.addItem(.separator())
    menu.addItem(SidebarNativeMenuItem(
      title: String(localized: "Close Folder and Chats"),
      systemImage: "xmark",
      action: configuration.actions.close
    ))
    return menu
  }

  override func prepareForReuse() {
    super.prepareForReuse()
    configuration = nil
    primaryAction = nil
    emojiPopover?.performClose(nil)
    emojiPopover = nil
    disclosureView.prepareForReuse()
    folderIconView.prepareForReuse()
    unreadBadge.prepareForReuse()
    newThreadButton.isHidden = true
    setAccessibilityCustomActions([])
  }

  override func interactionTarget(at point: NSPoint) -> InteractionTarget {
    if folderIconHitRect().contains(point) { return .accessory(0) }
    if disclosureView.frame.contains(point) { return .accessory(1) }
    return .primary
  }

  override func performAccessoryAction(_ target: InteractionTarget) {
    switch target {
    case .accessory(0): performDisclosureToggle()
    case .accessory(1): performDisclosureToggle()
    default: break
    }
  }

  override func interactionPresentationDidChange() {
    updateAccessibility()
  }

  private func performDisclosureToggle() {
    guard let configuration else { return }
    displayedExpanded.toggle()
    configureFolderIcon()
    configureDisclosureVisual()
    configureUnreadBadge()
    updateAccessibility()
    needsLayout = true
    configuration.actions.toggleDisclosure()
  }

  private func configureFolderIcon() {
    guard let configuration else { return }
    folderIconView.toolTip = displayedExpanded ? String(localized: "Collapse folder") : String(localized: "Expand folder")
    folderIconView.configure {
      SidebarFolderIcon(
        emoji: configuration.presentation.emoji,
        size: configuration.size.iconSize
      )
    }
  }

  private func configureDisclosureVisual() {
    guard let configuration else { return }
    disclosureView.toolTip = displayedExpanded ? String(localized: "Collapse folder") : String(localized: "Expand folder")
    disclosureView.configure {
      SidebarChatDisclosureIcon(
        isExpanded: displayedExpanded,
        rowHeight: configuration.size.folderRowHeight,
        animates: allowsAnimations
          && !NSWorkspace.shared.accessibilityDisplayShouldReduceMotion
      )
    }
  }

  private func configureUnreadBadge() {
    guard let configuration else { return }
    unreadBadge.configure(
      unreadCount: configuration.presentation.unreadCount,
      hasUnreadMark: false,
      prominent: configuration.presentation.prominentUnreadCount > 0,
      style: configuration.unreadBadgeStyle,
      animatesChanges: allowsAnimations
    )
    unreadBadge.setPlacementVisible(
      displayedExpanded == false,
      animated: allowsAnimations
    )
  }

  private func updateBackground() {
    guard configuration != nil else { return }
    rowBackground.update(
      selected: hasSelectedPresentation,
      hovered: hasHoverPresentation,
      dropTargeted: interactionPresentation.dragMode == .dropTarget
    )
  }

  private func updateAccessibility() {
    guard let configuration else { return }
    setAccessibilityLabel(configuration.presentation.title)
    setAccessibilityValue(folderDetail(configuration.presentation))
    var actions = [
      NSAccessibilityCustomAction(
        name: "Choose folder emoji"
      ) { [weak self] in
        self?.showEmojiPicker()
        return self != nil
      },
      NSAccessibilityCustomAction(
        name: displayedExpanded ? "Collapse folder" : "Expand folder"
      ) { [weak self] in
        self?.performDisclosureToggle()
        return self != nil
      },
    ]
    actions.append(NSAccessibilityCustomAction(
      name: configuration.presentation.isPinned ? "Unpin" : "Pin"
    ) {
      configuration.actions.togglePin()
      return true
    })
    actions.append(NSAccessibilityCustomAction(name: "Mark All Read") {
      configuration.actions.markAllRead()
      return true
    })
    if let newThread = configuration.actions.newThread {
      actions.append(NSAccessibilityCustomAction(name: "New thread in folder") {
        newThread()
        return true
      })
    }
    actions.append(NSAccessibilityCustomAction(name: "Rename folder") {
      configuration.actions.rename()
      return true
    })
    if configuration.presentation.childCount == 0 {
      actions.append(NSAccessibilityCustomAction(name: "Delete folder") {
        configuration.actions.ungroup()
        return true
      })
    } else {
      actions.append(NSAccessibilityCustomAction(name: "Ungroup and keep chats") {
        configuration.actions.ungroup()
        return true
      })
      actions.append(NSAccessibilityCustomAction(name: "Close folder and chats") {
        configuration.actions.close()
        return true
      })
    }
    setAccessibilityCustomActions(actions)
  }

  private func folderDetail(
    _ presentation: SidebarNativeRowConfiguration.FolderPresentation
  ) -> String {
    guard presentation.unreadCount > 0 else { return String(localized: "\(presentation.childCount) chats") }
    return String(localized: "\(presentation.childCount) chats, \(presentation.unreadCount) unread")
  }

  private func folderIconHitRect() -> CGRect {
    let size = SidebarNativeFolderRowMetrics.accessoryHitSize
    return CGRect(
      x: folderIconView.frame.midX - size / 2,
      y: folderIconView.frame.midY - size / 2,
      width: size,
      height: size
    )
  }

  private func disclosureHitRect(in painted: CGRect) -> CGRect {
    CGRect(
      x: painted.minX + (Theme.sidebarItemInnerSpacing - 24) / 2,
      y: painted.minY,
      width: 24,
      height: painted.height
    )
  }

  private func showEmojiPicker() {
    guard configuration != nil else { return }
    if emojiPopover?.isShown == true { return }
    let popover = EmojiPickerPopover2.makePopover { [weak self] selectedEmoji in
      guard let emoji = EmojiPickerValue.normalizedEmoji(from: selectedEmoji) else { return }
      self?.configuration?.actions.setEmoji(emoji)
    }
    emojiPopover = popover
    popover.show(
      relativeTo: folderIconView.bounds,
      of: folderIconView,
      preferredEdge: .maxX
    )
  }
}

@MainActor
private final class SidebarNativeFolderEmptyRowView: SidebarNativeContentView {
  private let titleField = SidebarNativeTextField()
  private var configuration: SidebarNativeRowConfiguration.FolderEmpty?

  override init(frame frameRect: NSRect) {
    super.init(frame: frameRect)
    addSubview(titleField)
    titleField.font = .systemFont(ofSize: 13)
    titleField.textColor = .tertiaryLabelColor
    titleField.stringValue = String(
      localized: "Drop a chat here",
      comment: "Passive drop instruction inside an expanded empty sidebar folder."
    )
    setAccessibilityLabel(titleField.stringValue)
  }

  @available(*, unavailable)
  required init?(coder: NSCoder) {
    fatalError("init(coder:) has not been implemented")
  }

  func configure(_ configuration: SidebarNativeRowConfiguration.FolderEmpty) {
    self.configuration = configuration
    needsLayout = true
  }

  override func layout() {
    super.layout()
    guard let configuration else { return }
    let leading = Theme.sidebarItemOuterSpacing
      + Theme.sidebarItemInnerSpacing
      + SidebarChatRowLayout.contentIndentation(
        level: 1,
        size: configuration.size,
        showsIcon: true
      )
      + configuration.size.iconSize
      + 8
    titleField.frame = CGRect(
      x: leading,
      y: bounds.midY - 9,
      width: max(bounds.maxX - Theme.sidebarItemOuterSpacing - leading, 0),
      height: 18
    )
  }
}

@MainActor
private final class SidebarNativeChatRowView: SidebarNativeInteractiveContentView {
  private let rowBackground = SidebarNativeRowBackgroundView()
  private let unreadDotBadge = SidebarNativeUnreadBadgeView()
  private let identityView = SidebarNativeIdentityView()
  private let titleField = SidebarNativeTextField()
  private let previewView = SidebarNativeComposeActivityView()
  private let titleActivityView = SidebarNativeComposeActivityView()
  private let trailingUnreadBadge = SidebarNativeUnreadBadgeView()
  private let activityBadge = SidebarNativeActivityBadgeView()
  private let closeButton = SidebarNativeCloseButton()
  /// In the trailing slot on hover; × sits to its left.
  private let newSubthreadButton = SidebarNativeCloseButton()
  private let disclosureView = SidebarNativeHostedVisualView()
  private var configuration: SidebarNativeRowConfiguration.Chat?
  private var displayedDisclosureExpanded: Bool?
  private var hierarchyAnimationToken: UUID?
  private var titleNaturalWidth: CGFloat = 0
  private var installedTooltipTitle: String?

  override init(frame frameRect: NSRect) {
    super.init(frame: frameRect)
    wantsLayer = true
    addSubview(rowBackground)
    addSubview(unreadDotBadge)
    addSubview(identityView)
    addSubview(titleField)
    addSubview(previewView)
    addSubview(titleActivityView)
    addSubview(trailingUnreadBadge)
    addSubview(activityBadge)
    addSubview(closeButton)
    addSubview(newSubthreadButton)
    addSubview(disclosureView)

    titleField.font = .systemFont(ofSize: 13)
    newSubthreadButton.configureSidebarPlus(
      label: String(localized: "New Thread"),
      target: self,
      action: #selector(newSubthreadButtonPressed)
    )
    closeButton.title = ""
    closeButton.image = NSImage(systemSymbolName: "xmark", accessibilityDescription: "Close from Sidebar")
    closeButton.symbolConfiguration = .init(pointSize: 9, weight: .semibold)
    closeButton.imagePosition = .imageOnly
    closeButton.controlSize = .small
    closeButton.isBordered = false
    closeButton.contentTintColor = .secondaryLabelColor
    closeButton.target = self
    closeButton.action = #selector(closeButtonPressed)
    closeButton.toolTip = String(localized: "Close from Sidebar. Find this chat again in All Chats.")
    closeButton.setAccessibilityLabel(String(localized: "Close from Sidebar"))
    closeButton.isHidden = true
    titleActivityView.visibilityChanged = { [weak self] in
      self?.needsLayout = true
    }
    setAccessibilityRole(.button)
  }

  @available(*, unavailable)
  required init?(coder: NSCoder) {
    fatalError("init(coder:) has not been implemented")
  }

  func configure(_ configuration: SidebarNativeRowConfiguration.Chat) {
    let previousConfiguration = self.configuration
    if let previousPresentation = previousConfiguration?.presentation,
       previousPresentation.peerID != configuration.presentation.peerID
       || previousPresentation.title != configuration.presentation.title {
      clearTitleTooltip()
    }
    let hierarchyChanged = previousConfiguration.map {
      $0.presentation.peerID == configuration.presentation.peerID
        && ($0.indentationLevel != configuration.indentationLevel
          || $0.showsIcon != configuration.showsIcon)
    } ?? false
    let animatesHierarchyChange = hierarchyChanged
      && allowsAnimations
      && !NSWorkspace.shared.accessibilityDisplayShouldReduceMotion
    if animatesHierarchyChange {
      layoutSubtreeIfNeeded()
    }
    let previousHierarchyFrames = animatesHierarchyChange
      ? currentHierarchyFrames()
      : nil
    let previousIdentityOpacity = identityView.layer?.presentation()?.opacity
      ?? identityView.layer?.opacity
      ?? (identityView.isHidden ? 0 : 1)
    if hierarchyChanged || previousConfiguration?.presentation.peerID
      != configuration.presentation.peerID {
      cancelHierarchyAnimations()
    }

    self.configuration = configuration
    displayedDisclosureExpanded = configuration.disclosureExpanded
    primaryAction = configuration.actions.open
    doubleClickAction = { [weak self] in
      guard let self, let configuration = self.configuration else { return }
      if configuration.isTemporary {
        configuration.actions.persist()
      }
      if configuration.presentation.parentChatID != nil {
        configuration.actions.rename()
      }
    }

    let presentation = configuration.presentation
    titleField.stringValue = presentation.title
    let titleFont = NSFont.systemFont(ofSize: SidebarNativeChatRowMetrics.titleFontSize)
    titleField.font = configuration.isTemporary
      ? NSFontManager.shared.convert(titleFont, toHaveTrait: .italicFontMask)
      : titleFont
    titleNaturalWidth = ceil(titleField.intrinsicContentSize.width)
    titleField.textColor = configuration.titleDimmed ? .secondaryLabelColor : .labelColor

    if configuration.showsIcon {
      identityView.isHidden = false
      identityView.configure(
        identity: presentation.identity,
        size: configuration.size.iconSize,
        hasBackgroundShape: configuration.size != .compact
      )
    } else if animatesHierarchyChange, previousConfiguration?.showsIcon == true {
      // Preserve the outgoing identity pixels until the hierarchy morph ends.
      identityView.isHidden = false
    } else {
      identityView.isHidden = true
      identityView.prepareForReuse()
    }

    previewView.configure(
      peer: presentation.peerID,
      preview: presentation.preview,
      showsText: true,
      dimmed: configuration.titleDimmed,
      animatesChanges: allowsAnimations
    )
    titleActivityView.configure(
      peer: presentation.peerID,
      preview: "",
      showsText: false,
      animatesChanges: allowsAnimations
    )

    configureUnreadBadges()

    configureDisclosureVisual()
    updateControlPresentation(animated: false)
    updateBackground()
    updateAccessibility()
    needsLayout = true
    if let previousHierarchyFrames {
      layoutSubtreeIfNeeded()
      animateHierarchyChange(
        from: previousHierarchyFrames,
        previousShowsIcon: previousConfiguration?.showsIcon == true,
        previousIdentityOpacity: previousIdentityOpacity
      )
    }
  }

  override func layout() {
    super.layout()
    guard let configuration else { return }
    let presentation = configuration.presentation
    let painted = bounds.insetBy(dx: 8, dy: SidebarCollectionRow.itemVisualEdgeInset)
    rowBackground.frame = painted

    let indentation = SidebarChatRowLayout.contentIndentation(
      level: min(configuration.indentationLevel, 3),
      size: configuration.size,
      showsIcon: configuration.showsIcon
    )
    var leading = painted.minX + Theme.sidebarItemInnerSpacing + indentation
    if configuration.showsIcon {
      let iconSize = configuration.size.iconSize
      identityView.frame = CGRect(
        x: leading,
        y: painted.midY - iconSize / 2,
        width: iconSize,
        height: iconSize
      )
      leading = identityView.frame.maxX + 8
    }

    unreadDotBadge.frame = SidebarChatRowLayout.unreadDotFrame(in: painted)

    disclosureView.frame = disclosureHitRect(in: painted)

    newSubthreadButton.frame = newSubthreadButtonRect(in: painted)
    closeButton.frame = closeButtonRect(in: painted)
    // Trailing badges keep their resting slot; the hover controls replace them
    // in place instead of pushing them toward the title.
    let restingTrailing = painted.maxX - Theme.sidebarItemOuterSpacing
    let hoverControlsTrailing: CGFloat? = if showsCloseControl {
      closeButton.frame.minX - SidebarNativeChatRowMetrics.closeTextSpacing
    } else if showsNewSubthreadControl {
      newSubthreadButton.frame.minX - SidebarNativeChatRowMetrics.closeTextSpacing
    } else {
      nil
    }
    // The activity badge sits just before the unread dot or count, so those stay aligned on the edge.
    let showsUnreadDot = unreadDotBadge.occupiesLayout
    let activityTrailing = showsUnreadDot
      ? restingTrailing - SidebarChatRowLayout.trailingControlSize
      : restingTrailing
    let activityReserve = activityBadge.isShown
      ? SidebarNativeActivityBadgeView.size + SidebarNativeActivityBadgeView.spacing
      : 0
    var availableTrailing = if showsUnreadDot, !activityBadge.isShown {
      unreadDotBadge.frame.minX - SidebarChatRowLayout.unreadDotTextSpacing
    } else {
      activityTrailing - activityReserve
    }
    let showsPreview = configuration.size != .compact
    let badgeBelongsToPreview = configuration.unreadBadgeStyle == .numbered
      && (displayedUnread.count > 0 || displayedUnread.mark)
      && showsPreview
    let keepsNumberedUnreadNearContent = self.keepsNumberedUnreadNearContent
    if keepsNumberedUnreadNearContent, let hoverControlsTrailing {
      // An inline count stays visible beside the content, so it yields to the controls.
      availableTrailing = min(availableTrailing, hoverControlsTrailing)
    }
    // Text runs up to the controls while they cover the hidden trailing badges.
    let textTrailing = hoverControlsTrailing ?? availableTrailing

    if showsPreview {
      let titleHeight = SidebarNativeChatRowMetrics.titleLineHeight
      let previewHeight = SidebarNativeChatRowMetrics.previewLineHeight
      let previewTop = titleHeight + SidebarNativeChatRowMetrics.titlePreviewSpacing
      let top = painted.midY - (previewTop + previewHeight) / 2
      titleField.frame = CGRect(
        x: leading,
        y: top,
        width: max(textTrailing - leading, 0),
        height: titleHeight
      )
      var previewTrailing = textTrailing
      if badgeBelongsToPreview, trailingUnreadBadge.occupiesLayout {
        let width = trailingUnreadBadge.fittingWidth
        let badgeLeading = if keepsNumberedUnreadNearContent {
          SidebarChatRowLayout.inlineAccessoryLeading(
            contentLeading: leading,
            preferredContentWidth: previewView.fittingWidth,
            accessoryWidth: width,
            availableTrailing: availableTrailing,
            spacing: 5
          )
        } else {
          availableTrailing - width
        }
        trailingUnreadBadge.frame = CGRect(
          x: badgeLeading,
          y: top + previewTop + previewHeight / 2 - 8,
          width: width,
          height: 16
        )
        if keepsNumberedUnreadNearContent || hoverControlsTrailing == nil {
          previewTrailing = trailingUnreadBadge.frame.minX - 5
        }
      }
      previewView.frame = CGRect(
        x: leading,
        y: top + previewTop,
        width: max(previewTrailing - leading, 0),
        height: previewHeight
      )
      previewView.isHidden = false
      titleActivityView.frame = .zero
    } else {
      var titleTrailing = textTrailing
      var nestedTitleWidth: CGFloat?
      // The hover controls take over the activity indicator's trailing slot.
      let showsTitleActivity = titleActivityView.isActivityVisible
        && !showsCloseControl
        && !showsNewSubthreadControl
      if trailingUnreadBadge.occupiesLayout {
        let badgeWidth = trailingUnreadBadge.fittingWidth
        if keepsNumberedUnreadNearContent {
          let activityWidth: CGFloat = showsTitleActivity ? 16 : 0
          let activitySpacing: CGFloat = activityWidth > 0 ? 8 : 0
          let badgeSpacing: CGFloat = 8
          let accessoryWidth = activitySpacing + activityWidth + badgeSpacing + badgeWidth
          let preferredTitleWidth = ceil(titleField.intrinsicContentSize.width)
          let titleWidth = min(
            preferredTitleWidth,
            max(availableTrailing - leading - accessoryWidth, 0)
          )
          nestedTitleWidth = titleWidth
          var accessoryLeading = leading + titleWidth
          if activityWidth > 0 {
            accessoryLeading += activitySpacing
            titleActivityView.frame = CGRect(
              x: accessoryLeading,
              y: painted.midY - 6,
              width: activityWidth,
              height: 12
            )
            accessoryLeading = titleActivityView.frame.maxX
          } else {
            titleActivityView.frame = .zero
          }
          accessoryLeading += badgeSpacing
          trailingUnreadBadge.frame = CGRect(
            x: accessoryLeading,
            y: painted.midY - 8,
            width: badgeWidth,
            height: 16
          )
        } else {
          trailingUnreadBadge.frame = CGRect(
            x: availableTrailing - badgeWidth,
            y: painted.midY - 8,
            width: badgeWidth,
            height: 16
          )
          titleTrailing = hoverControlsTrailing ?? trailingUnreadBadge.frame.minX - 8
        }
      }
      if !keepsNumberedUnreadNearContent, showsTitleActivity {
        titleActivityView.frame = CGRect(
          x: titleTrailing - 16,
          y: painted.midY - 6,
          width: 16,
          height: 12
        )
        titleTrailing = titleActivityView.frame.minX - 8
      } else if !keepsNumberedUnreadNearContent {
        titleActivityView.frame = .zero
      }
      titleField.frame = CGRect(
        x: leading,
        y: painted.midY - 9,
        width: nestedTitleWidth ?? max(titleTrailing - leading, 0),
        height: 18
      )
      previewView.frame = .zero
      previewView.isHidden = true
    }
    layoutActivityBadge(
      trailing: activityTrailing,
      reserve: activityReserve,
      // The dot is centered in the row, so a badge beside it is too.
      lineMidY: showsPreview && configuration.unreadBadgeStyle == .numbered
        ? previewView.frame.midY
        : painted.midY,
      countSharesLine: trailingUnreadBadge.occupiesLayout
        && !keepsNumberedUnreadNearContent
        && (!showsPreview || badgeBelongsToPreview)
    )
    updateTitleTooltip()
  }

  private func layoutActivityBadge(trailing: CGFloat, reserve: CGFloat, lineMidY: CGFloat, countSharesLine: Bool) {
    guard activityBadge.isShown else {
      activityBadge.frame = .zero
      return
    }
    let size = SidebarNativeActivityBadgeView.size
    if countSharesLine {
      // Slide the count into the reserved edge slot and put the badge where it was.
      trailingUnreadBadge.frame.origin.x += reserve
      activityBadge.frame = CGRect(
        x: trailingUnreadBadge.frame.minX - SidebarNativeActivityBadgeView.spacing - size,
        y: lineMidY - size / 2,
        width: size,
        height: size
      )
    } else {
      activityBadge.frame = CGRect(x: trailing - size, y: lineMidY - size / 2, width: size, height: size)
    }
  }

  private var hierarchyViews: [NSView] {
    [identityView, titleField, previewView, titleActivityView]
  }

  private func currentHierarchyFrames() -> [CGRect] {
    hierarchyViews.map { view in
      view.layer?.presentation()?.frame ?? view.frame
    }
  }

  private func animateHierarchyChange(
    from previousFrames: [CGRect],
    previousShowsIcon: Bool,
    previousIdentityOpacity: Float
  ) {
    for (view, previousFrame) in zip(hierarchyViews, previousFrames) {
      guard previousFrame.width > 0,
            previousFrame.height > 0,
            view.frame.width > 0,
            view.frame.height > 0,
            let layer = view.layer
      else { continue }

      let deltaX = previousFrame.minX - view.frame.minX
      let deltaY = previousFrame.minY - view.frame.minY
      guard abs(deltaX) > 0.5 || abs(deltaY) > 0.5 else { continue }
      CATransaction.begin()
      CATransaction.setDisableActions(true)
      layer.transform = CATransform3DIdentity
      CATransaction.commit()

      let animation = CABasicAnimation(keyPath: "transform")
      animation.fromValue = NSValue(
        caTransform3D: CATransform3DMakeTranslation(deltaX, deltaY, 0)
      )
      animation.toValue = NSValue(caTransform3D: CATransform3DIdentity)
      animation.duration = SidebarDisclosureMotion.duration
      animation.timingFunction = CAMediaTimingFunction(
        controlPoints: Float(SidebarDisclosureMotion.controlPoint1.x),
        Float(SidebarDisclosureMotion.controlPoint1.y),
        Float(SidebarDisclosureMotion.controlPoint2.x),
        Float(SidebarDisclosureMotion.controlPoint2.y)
      )
      layer.add(animation, forKey: "sidebar-hierarchy-slide")
    }

    guard previousShowsIcon != configuration?.showsIcon,
          let identityLayer = identityView.layer
    else { return }
    let token = UUID()
    hierarchyAnimationToken = token
    let targetOpacity: Float = configuration?.showsIcon == true ? 1 : 0
    let sourceOpacity: Float = previousShowsIcon ? previousIdentityOpacity : 0
    identityView.isHidden = false
    CATransaction.begin()
    CATransaction.setCompletionBlock { [weak self] in
      Task { @MainActor in
        guard let self, self.hierarchyAnimationToken == token else { return }
        self.hierarchyAnimationToken = nil
        if self.configuration?.showsIcon == true {
          self.identityView.isHidden = false
        } else {
          self.identityView.isHidden = true
          self.identityView.prepareForReuse()
        }
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        self.identityView.layer?.opacity = 1
        CATransaction.commit()
      }
    }
    CATransaction.setDisableActions(true)
    identityLayer.opacity = targetOpacity
    let fade = CABasicAnimation(keyPath: "opacity")
    fade.fromValue = sourceOpacity
    fade.toValue = targetOpacity
    fade.duration = SidebarDisclosureMotion.duration
    fade.timingFunction = CAMediaTimingFunction(
      controlPoints: Float(SidebarDisclosureMotion.controlPoint1.x),
      Float(SidebarDisclosureMotion.controlPoint1.y),
      Float(SidebarDisclosureMotion.controlPoint2.x),
      Float(SidebarDisclosureMotion.controlPoint2.y)
    )
    identityLayer.add(fade, forKey: "sidebar-hierarchy-identity")
    CATransaction.commit()
  }

  private func cancelHierarchyAnimations() {
    hierarchyAnimationToken = nil
    for view in hierarchyViews {
      view.layer?.removeAnimation(forKey: "sidebar-hierarchy-slide")
    }
    identityView.layer?.removeAnimation(forKey: "sidebar-hierarchy-identity")
    CATransaction.begin()
    CATransaction.setDisableActions(true)
    identityView.layer?.opacity = 1
    CATransaction.commit()
  }

  override func hoverDidChange() {
    updateControlPresentation(animated: true)
    updateBackground()
  }

  override func pressDidChange() {
    updateBackground()
  }

  override func keyDown(with event: NSEvent) {
    guard let configuration else {
      super.keyDown(with: event)
      return
    }
    if event.keyCode == 123, displayedDisclosureExpanded == true {
      performDisclosureToggle()
      return
    }
    if event.keyCode == 124, displayedDisclosureExpanded == false {
      performDisclosureToggle()
      return
    }
    if event.keyCode == 51, configuration.showsCloseButton {
      configuration.actions.close()
      return
    }
    super.keyDown(with: event)
  }

  override func menu(for _: NSEvent) -> NSMenu? {
    guard let configuration else { return nil }
    if let menu = selectionContextMenu?() { return menu }
    let presentation = configuration.presentation
    let actions = configuration.actions
    let menu = NSMenu()
    if let newSubthread = actions.newSubthread {
      menu.addItem(SidebarNativeMenuItem(
        title: actions.newSubthreadTitle,
        systemImage: "square.and.pencil",
        action: newSubthread
      ))
      menu.addItem(.separator())
    }
    menu.addItem(SidebarNativeMenuItem(
      title: String(localized: "Open in New Tab"),
      systemImage: "plus.rectangle.on.rectangle",
      action: actions.openInNewTab
    ))
    menu.addItem(SidebarNativeMenuItem(
      title: String(localized: "Open in New Window"),
      systemImage: "macwindow",
      action: actions.openInNewWindow
    ))
    menu.addItem(SidebarNativeMenuItem(
      title: String(localized: "Copy Link"),
      systemImage: "link"
    ) {
      ChatMenuActions.copyLink(for: presentation.peerID)
    })
    if presentation.parentChatID != nil {
      menu.addItem(SidebarNativeMenuItem(
        title: String(localized: "Rename Thread…"),
        systemImage: "pencil",
        action: actions.rename
      ))
    }
    menu.addItem(.separator())

    if configuration.isTemporary, configuration.canCloseFromSidebar {
      menu.addItem(SidebarNativeMenuItem(
        title: String(localized: "Close from Sidebar"),
        systemImage: "xmark",
        action: actions.close
      ))
      menu.addItem(.separator())
    }

    if configuration.isTemporary {
      menu.addItem(SidebarNativeMenuItem(
        title: String(localized: "Keep in Sidebar"),
        systemImage: "sidebar.left",
        action: actions.persist
      ))
      if let markAllRead = actions.markAllRead {
        menu.addItem(SidebarNativeMenuItem(
          title: String(localized: "Mark All Read"),
          systemImage: "checkmark.message.fill",
          action: markAllRead
        ))
      }
    } else {
      if presentation.pinned || presentation.folderID == nil {
        menu.addItem(SidebarNativeMenuItem(
          title: presentation.pinned ? String(localized: "Unpin") : String(localized: "Pin"),
          systemImage: presentation.pinned ? "pin.slash.fill" : "pin.fill",
          action: actions.togglePin
        ))
      }
      menu.addItem(SidebarNativeMenuItem(
        title: presentation.unread || presentation.activityBadge != nil ? String(localized: "Mark Read") : String(localized: "Mark Unread"),
        systemImage: presentation.unread || presentation.activityBadge != nil
          ? "checkmark.message.fill"
          : "envelope.badge.fill",
        action: actions.toggleReadUnread
      ))
      if let markAllRead = actions.markAllRead {
        menu.addItem(SidebarNativeMenuItem(
          title: String(localized: "Mark All Read"),
          systemImage: "checkmark.message.fill",
          action: markAllRead
        ))
      }
      if configuration.canCloseFromSidebar {
        menu.addItem(SidebarNativeMenuItem(
          title: String(localized: "Close from Sidebar"),
          systemImage: "xmark",
          action: actions.close
        ))
      }
      menu.addItem(SidebarNativeMenuItem(
        title: presentation.archived ? String(localized: "Unarchive") : String(localized: "Archive"),
        systemImage: "archivebox",
        action: actions.toggleArchive
      ))
      if let folderMenu = actions.folderMenu() {
        menu.addItem(.separator())
        let moveItem = NSMenuItem(title: String(localized: "Move to Folder"), action: nil, keyEquivalent: "")
        moveItem.image = NSImage(systemSymbolName: "folder", accessibilityDescription: nil)
        let moveMenu = NSMenu(title: String(localized: "Move to Folder"))
        for destination in folderMenu.destinations {
          moveMenu.addItem(SidebarNativeMenuItem(
            title: destination.title,
            systemImage: "folder",
            action: destination.move
          ))
        }
        if folderMenu.destinations.isEmpty {
          let empty = NSMenuItem(title: String(localized: "No other folders"), action: nil, keyEquivalent: "")
          empty.isEnabled = false
          moveMenu.addItem(empty)
        }
        menu.setSubmenu(moveMenu, for: moveItem)
        menu.addItem(moveItem)
        menu.addItem(SidebarNativeMenuItem(
          title: String(localized: "New Folder with Chat"),
          systemImage: "folder.badge.plus",
          action: folderMenu.create
        ))
        if let removeFromFolder = folderMenu.removeFromFolder {
          menu.addItem(SidebarNativeMenuItem(
            title: String(localized: "Remove from Folder"),
            systemImage: "folder.badge.minus",
            action: removeFromFolder
          ))
        }
      } else {
        menu.addItem(.separator())
        let newFolderItem = NSMenuItem(
          title: String(localized: "New Folder with Chat"),
          action: nil,
          keyEquivalent: ""
        )
        newFolderItem.subtitle = String(localized: "Available from Home")
        newFolderItem.image = NSImage(
          systemSymbolName: "folder.badge.plus",
          accessibilityDescription: nil
        )
        newFolderItem.isEnabled = false
        menu.addItem(newFolderItem)
      }
    }
    return menu
  }

  override func prepareForReuse() {
    super.prepareForReuse()
    clearTitleTooltip()
    cancelHierarchyAnimations()
    configuration = nil
    displayedDisclosureExpanded = nil
    titleNaturalWidth = 0
    primaryAction = nil
    doubleClickAction = nil
    identityView.prepareForReuse()
    previewView.prepareForReuse()
    titleActivityView.prepareForReuse()
    unreadDotBadge.prepareForReuse()
    trailingUnreadBadge.prepareForReuse()
    closeButton.isHidden = true
    newSubthreadButton.isHidden = true
    disclosureView.prepareForReuse()
    setAccessibilityCustomActions([])
  }

  override func setLayoutVisibility(_ isVisible: Bool) {
    super.setLayoutVisibility(isVisible)
    if isVisible {
      needsLayout = true
    } else {
      clearTitleTooltip()
    }
  }

  override func interactionTarget(at point: NSPoint) -> InteractionTarget {
    guard let configuration else { return .primary }
    let painted = bounds.insetBy(dx: 8, dy: SidebarCollectionRow.itemVisualEdgeInset)
    if configuration.disclosureExpanded != nil,
       disclosureHitRect(in: painted).contains(point) {
      return .accessory(1)
    }
    return .primary
  }

  override func blocksReorder(at point: NSPoint) -> Bool {
    guard let configuration else { return false }
    let painted = bounds.insetBy(dx: 8, dy: SidebarCollectionRow.itemVisualEdgeInset)
    if showsCloseControl, closeButton.frame.contains(point) {
      return true
    }
    if showsNewSubthreadControl, newSubthreadButton.frame.contains(point) {
      return true
    }
    return configuration.disclosureExpanded != nil
      && disclosureHitRect(in: painted).contains(point)
  }

  override func performAccessoryAction(_ target: InteractionTarget) {
    guard target == .accessory(1) else { return }
    performDisclosureToggle()
  }

  override func interactionPresentationDidChange() {
    updateAccessibility()
  }

  @objc private func closeButtonPressed() {
    configuration?.actions.close()
  }

  private var showsCloseControl: Bool {
    configuration?.showsCloseButton == true && hasHoverPresentation
  }

  @objc private func newSubthreadButtonPressed() {
    configuration?.actions.newSubthread?()
  }

  private var showsNewSubthreadControl: Bool {
    configuration?.actions.newSubthread != nil && hasHoverPresentation
  }

  /// Nested threads keep their count beside the title instead of on the trailing edge.
  private var keepsNumberedUnreadNearContent: Bool {
    (configuration?.indentationLevel ?? 0) > 0 && trailingUnreadBadge.occupiesLayout
  }

  /// Hover controls take the trailing slot by swapping out the badges that
  /// rest there, so nothing slides sideways when the pointer enters a row.
  private func updateTrailingBadgeVisibility() {
    let hoverControlsShown = showsCloseControl || showsNewSubthreadControl
    activityBadge.alphaValue = hoverControlsShown ? 0 : 1
    unreadDotBadge.setObscured(hoverControlsShown, animated: false)
    trailingUnreadBadge.setObscured(
      hoverControlsShown && !keepsNumberedUnreadNearContent,
      animated: false
    )
  }

  private func updateControlPresentation(animated: Bool) {
    guard let configuration else { return }
    let hasHoverAppearance = hasHoverPresentation
    let disclosureVisible = displayedDisclosureExpanded.map {
      !$0 || hasHoverAppearance
    } ?? false
    disclosureView.isHidden = displayedDisclosureExpanded == nil
    closeButton.isHidden = !showsCloseControl
    newSubthreadButton.isHidden = !showsNewSubthreadControl
    newSubthreadButton.toolTip = configuration.actions.newSubthreadTitle
    // The row's Close accessibility action remains available without hover.
    closeButton.isEnabled = configuration.showsCloseButton
    updateTrailingBadgeVisibility()

    let disclosureOpacity: CGFloat = disclosureVisible ? 1 : 0
    if animated,
       allowsAnimations,
       !NSWorkspace.shared.accessibilityDisplayShouldReduceMotion {
      NSAnimationContext.runAnimationGroup { context in
        context.duration = 0.14
        disclosureView.animator().alphaValue = disclosureOpacity
      }
    } else {
      disclosureView.alphaValue = disclosureOpacity
    }
    needsLayout = true
  }

  /// The trailing slot; the close button moves to its left while it shows.
  private func newSubthreadButtonRect(in painted: CGRect) -> CGRect {
    let size = SidebarNativeChatRowMetrics.closeButtonSize
    return CGRect(
      x: painted.maxX - Theme.sidebarItemOuterSpacing - size,
      y: painted.midY - size / 2,
      width: size,
      height: size
    )
  }

  private func closeButtonRect(in painted: CGRect) -> CGRect {
    let size = SidebarNativeChatRowMetrics.closeButtonSize
    guard !showsNewSubthreadControl else {
      return newSubthreadButtonRect(in: painted).offsetBy(
        dx: -(size + SidebarNativeChatRowMetrics.addCloseSpacing),
        dy: 0
      )
    }
    return CGRect(
      x: painted.maxX - Theme.sidebarItemOuterSpacing - size,
      y: painted.midY - size / 2,
      width: size,
      height: size
    )
  }

  private func disclosureHitRect(in painted: CGRect) -> CGRect {
    CGRect(
      x: painted.minX + (Theme.sidebarItemInnerSpacing - 24) / 2,
      y: painted.minY,
      width: 24,
      height: painted.height
    )
  }

  private func updateBackground() {
    guard let configuration else { return }
    rowBackground.update(
      selected: hasSelectedPresentation,
      hovered: hasHoverPresentation
    )
  }

  private func updateAccessibility() {
    guard let configuration else { return }
    let presentation = configuration.presentation
    setAccessibilityLabel(presentation.title)
    let unreadValue: String? = if displayedDisclosureExpanded == false, displayedUnread.count > 0 {
      "\(displayedUnread.count) unread chats including sub-threads"
    } else if presentation.unreadCount == 1 {
      "1 unread message"
    } else if presentation.unreadCount > 1 {
      "\(presentation.unreadCount) unread messages"
    } else if presentation.unreadMark {
      "Marked unread"
    } else if presentation.unread {
      "Unread"
    } else {
      nil
    }
    let activityValue = displayedActivityBadge?.accessibilityLabel
    let accessibilityValue = [activityValue, unreadValue].compactMap(\.self).joined(separator: ", ")
    setAccessibilityValue(accessibilityValue.isEmpty ? nil : accessibilityValue)
    setAccessibilitySelected(interactionPresentation.selected)

    var actions: [NSAccessibilityCustomAction] = []
    if let newSubthread = configuration.actions.newSubthread {
      actions.append(NSAccessibilityCustomAction(name: configuration.actions.newSubthreadTitle) {
        newSubthread()
        return true
      })
    }
    if configuration.canCloseFromSidebar {
      actions.append(NSAccessibilityCustomAction(name: "Close from Sidebar") {
        configuration.actions.close()
        return true
      })
    }
    if let expanded = displayedDisclosureExpanded {
      actions.append(NSAccessibilityCustomAction(
        name: expanded ? "Collapse reply threads" : "Expand reply threads"
      ) { [weak self] in
        guard let self else { return false }
        self.performDisclosureToggle()
        return true
      })
    }
    if configuration.isTemporary {
      actions.append(NSAccessibilityCustomAction(name: "Keep in Sidebar") {
        configuration.actions.persist()
        return true
      })
    } else {
      if presentation.pinned || presentation.folderID == nil {
        actions.append(NSAccessibilityCustomAction(name: presentation.pinned ? "Unpin" : "Pin") {
          configuration.actions.togglePin()
          return true
        })
      }
      actions.append(NSAccessibilityCustomAction(
        name: presentation.unread || presentation.activityBadge != nil ? "Mark Read" : "Mark Unread"
      ) {
        configuration.actions.toggleReadUnread()
        return true
      })
    }
    if let markAllRead = configuration.actions.markAllRead {
      actions.append(NSAccessibilityCustomAction(name: "Mark All Read") {
        markAllRead()
        return true
      })
    }
    setAccessibilityCustomActions(actions)
  }

  private var displayedUnread: (count: Int, mark: Bool, prominent: Bool) {
    guard let configuration else { return (0, false, false) }
    let own = configuration.presentation
    let includesChildren = displayedDisclosureExpanded == false
    return (
      includesChildren
        ? configuration.descendantUnreadCount + (own.unread ? 1 : 0)
        : (own.unread ? own.unreadCount : 0),
      own.unread && own.unreadMark,
      (own.unread && own.prominentUnreadDot)
        || (includesChildren && configuration.descendantProminentUnreadCount > 0)
    )
  }

  /// A collapsed parent also shows the strongest badge among its threads.
  private var displayedActivityBadge: ChatListActivityBadge? {
    guard let configuration else { return nil }
    let own = configuration.presentation.activityBadge
    guard displayedDisclosureExpanded == false else { return own }
    return .strongest(own, configuration.descendantActivityBadge)
  }

  private func configureUnreadBadges() {
    guard let configuration else { return }
    activityBadge.configure(displayedActivityBadge, prominent: configuration.presentation.prominentUnreadDot)
    let unread = displayedUnread
    trailingUnreadBadge.configure(
      unreadCount: unread.count,
      hasUnreadMark: unread.mark,
      prominent: unread.prominent,
      style: configuration.unreadBadgeStyle,
      animatesChanges: allowsAnimations
    )
    trailingUnreadBadge.setPlacementVisible(
      configuration.unreadBadgeStyle == .numbered,
      animated: allowsAnimations
    )
    unreadDotBadge.configure(
      unreadCount: unread.count,
      hasUnreadMark: unread.mark,
      prominent: unread.prominent,
      style: .dot,
      animatesChanges: allowsAnimations
    )
    unreadDotBadge.setPlacementVisible(
      configuration.unreadBadgeStyle == .dot,
      animated: allowsAnimations
    )
  }

  private func performDisclosureToggle() {
    guard let configuration, let displayedDisclosureExpanded else { return }
    self.displayedDisclosureExpanded = !displayedDisclosureExpanded
    configureUnreadBadges()
    needsLayout = true
    configureDisclosureVisual()
    updateControlPresentation(animated: false)
    updateAccessibility()
    configuration.actions.toggleDisclosure()
  }

  private func configureDisclosureVisual() {
    guard let configuration else { return }
    disclosureView.toolTip = displayedDisclosureExpanded == true
      ? "Collapse reply threads"
      : "Expand reply threads"
    disclosureView.configure {
      SidebarChatDisclosureIcon(
        isExpanded: displayedDisclosureExpanded == true,
        rowHeight: configuration.size.rowHeight,
        animates: allowsAnimations
          && !NSWorkspace.shared.accessibilityDisplayShouldReduceMotion
      )
    }
  }

  private func updateTitleTooltip() {
    // The existing attachment adds tracking only. This label remains outside
    // hit testing, so the row keeps exclusive click, menu, and drag ownership.
    guard isLayoutVisible,
          let title = configuration?.presentation.title,
          !title.isEmpty,
          titleField.bounds.width > 0,
          titleNaturalWidth > titleField.bounds.width + 0.5
    else {
      clearTitleTooltip()
      return
    }
    guard installedTooltipTitle != title else { return }

    clearTitleTooltip()
    installedTooltipTitle = title
    titleField.setInlineTooltip(verbatim: title, placement: .right)
    if let window = titleField.window {
      let mouseLocation = titleField.convert(window.mouseLocationOutsideOfEventStream, from: nil)
      if titleField.bounds.contains(mouseLocation) {
        // Truncation can begin while the pointer is already over the title,
        // such as when the close control appears. A newly installed tracking
        // area will not emit mouseEntered until the pointer moves.
        titleField.showInlineTooltip()
      }
    }
  }

  private func clearTitleTooltip() {
    guard installedTooltipTitle != nil else { return }
    titleField.removeInlineTooltip()
    installedTooltipTitle = nil
  }
}

@MainActor
@Observable
private final class SidebarNativeUnreadBadgeState {
  struct Value: Equatable {
    var unreadCount = 0
    var hasUnreadMark = false
    var prominent = false
    var style = UnreadBadgeStyle.dot
    var animatesChanges = false
  }

  var value = Value()
}

private struct SidebarNativeUnreadBadgeRoot: View {
  let state: SidebarNativeUnreadBadgeState

  var body: some View {
    let value = state.value
    UnreadBadge(
      unreadCount: value.unreadCount,
      hasUnreadMark: value.hasUnreadMark,
      prominent: value.prominent,
      style: value.style,
      dotSize: Theme.sidebarItemUnreadDotSize
    )
    .fixedSize()
    .transaction { transaction in
      if value.animatesChanges == false {
        transaction.animation = nil
        transaction.disablesAnimations = true
      }
    }
  }
}

/// "@", reply or heart capsule shown beside a chat's unread count.
@MainActor
private final class SidebarNativeActivityBadgeView: NSView {
  static let size: CGFloat = 16
  static let spacing: CGFloat = 4

  private let imageView = NSImageView()
  private(set) var badge: ChatListActivityBadge?
  private var prominent = true
  var isShown: Bool { badge != nil }

  override var isFlipped: Bool { true }

  override init(frame frameRect: NSRect) {
    super.init(frame: frameRect)
    wantsLayer = true
    layer?.cornerRadius = Self.size / 2
    imageView.imageScaling = .scaleProportionallyDown
    imageView.contentTintColor = .white
    addSubview(imageView)
    setAccessibilityElement(false)
    isHidden = true
  }

  @available(*, unavailable)
  required init?(coder: NSCoder) {
    fatalError("init(coder:) has not been implemented")
  }

  /// Mentions and replies always use the accent color; reactions follow the row's prominence,
  /// like its unread count.
  func configure(_ badge: ChatListActivityBadge?, prominent: Bool) {
    guard badge != self.badge || prominent != self.prominent else { return }
    self.badge = badge
    self.prominent = prominent
    isHidden = badge == nil
    guard let badge else { return }
    let symbol = switch badge {
      case .mention: "at"
      case .reaction: "heart.fill"
    }
    imageView.image = NSImage(systemSymbolName: symbol, accessibilityDescription: nil)?
      .withSymbolConfiguration(.init(pointSize: badge == .mention ? 9.5 : 8, weight: .bold))
    needsDisplay = true
    needsLayout = true
  }

  override func layout() {
    super.layout()
    imageView.frame = bounds.insetBy(dx: 3, dy: 3)
  }

  override var wantsUpdateLayer: Bool { true }

  override func updateLayer() {
    // A standard-row heart matches the standard unread count (UnreadCountBadge).
    let isMutedHeart = badge == .reaction && !prominent
    let isDark = effectiveAppearance.bestMatch(from: [.aqua, .darkAqua]) == .darkAqua
    layer?.backgroundColor = switch badge {
      case .reaction where prominent: NSColor.systemPink.cgColor
      case .reaction: (isDark ? NSColor.white.withAlphaComponent(0.16) : NSColor.black.withAlphaComponent(0.09)).cgColor
      default: NSColor.controlAccentColor.cgColor
    }
    imageView.contentTintColor = isMutedHeart ? NSColor.labelColor.withAlphaComponent(0.76) : .white
  }

  override func viewDidChangeEffectiveAppearance() {
    super.viewDidChangeEffectiveAppearance()
    needsDisplay = true
  }
}

@MainActor
private final class SidebarNativeUnreadBadgeView: NSView {
  private let state: SidebarNativeUnreadBadgeState
  private let hostedView: NSHostingView<SidebarNativeUnreadBadgeRoot>
  private var isVisible = false
  private var isNumbered = false
  private var count = 0
  private var placementVisible = false
  private var isObscured = false
  private var hasSetPlacement = false
  private var hasConfigured = false

  override var isFlipped: Bool { true }

  override init(frame frameRect: NSRect) {
    let state = SidebarNativeUnreadBadgeState()
    self.state = state
    hostedView = NSHostingView(rootView: SidebarNativeUnreadBadgeRoot(state: state))
    super.init(frame: frameRect)
    hostedView.sizingOptions = []
    hostedView.wantsLayer = true
    hostedView.clipsToBounds = true
    addSubview(hostedView)
    setAccessibilityElement(false)
    setAccessibilityHidden(true)
    hostedView.setAccessibilityElement(false)
    hostedView.setAccessibilityHidden(true)
  }

  @available(*, unavailable)
  required init?(coder: NSCoder) {
    fatalError("init(coder:) has not been implemented")
  }

  var fittingWidth: CGFloat {
    guard isVisible else { return 0 }
    guard isNumbered else { return Theme.sidebarItemUnreadDotSize }
    let width = (String(count) as NSString).size(withAttributes: [
      .font: NSFont.monospacedDigitSystemFont(ofSize: 10.5, weight: .semibold),
    ]).width
    return max(16, ceil(width) + 10)
  }

  var occupiesLayout: Bool {
    placementVisible && isVisible
  }

  func configure(
    unreadCount: Int,
    hasUnreadMark: Bool,
    prominent: Bool,
    style: UnreadBadgeStyle,
    animatesChanges: Bool = true
  ) {
    count = max(unreadCount, 0)
    isVisible = count > 0 || hasUnreadMark
    isNumbered = style == .numbered && count > 0
    state.value = SidebarNativeUnreadBadgeState.Value(
      unreadCount: count,
      hasUnreadMark: hasUnreadMark,
      prominent: prominent,
      style: style,
      animatesChanges: animatesChanges && hasConfigured
    )
    hasConfigured = true
    needsLayout = true
  }

  /// Placement is owned by AppKit (dot versus count), while
  /// unread appearance/disappearance remains owned by the shared SwiftUI
  /// `UnreadBadge`. Keeping the host mounted lets its exact scale/opacity and
  /// color behavior run instead of being cancelled by `isHidden`.
  func setPlacementVisible(_ visible: Bool, animated: Bool) {
    guard placementVisible != visible || !hasSetPlacement else { return }
    placementVisible = visible
    updateHostedVisibility(animated: animated && hasSetPlacement, duration: 0.18)
    hasSetPlacement = true
  }

  func setObscured(_ obscured: Bool, animated: Bool) {
    guard isObscured != obscured else { return }
    isObscured = obscured
    updateHostedVisibility(animated: animated, duration: 0.14)
  }

  override func layout() {
    super.layout()
    hostedView.frame = bounds
  }

  override func prepareForReuse() {
    super.prepareForReuse()
    isVisible = false
    isNumbered = false
    count = 0
    placementVisible = false
    isObscured = false
    hasSetPlacement = false
    hasConfigured = false
    hostedView.layer?.removeAllAnimations()
    hostedView.alphaValue = 0
    state.value = SidebarNativeUnreadBadgeState.Value()
  }

  override func hitTest(_: NSPoint) -> NSView? {
    nil
  }

  private func updateHostedVisibility(animated: Bool, duration: TimeInterval) {
    let alpha: CGFloat = placementVisible && !isObscured ? 1 : 0
    guard animated,
          !NSWorkspace.shared.accessibilityDisplayShouldReduceMotion
    else {
      hostedView.alphaValue = alpha
      return
    }
    NSAnimationContext.runAnimationGroup { context in
      context.duration = duration
      context.timingFunction = CAMediaTimingFunction(name: .easeInEaseOut)
      hostedView.animator().alphaValue = alpha
    }
  }

}

/// Appearance only; NSButton owns hit testing, highlighting, and activation.
@MainActor
private final class SidebarNativeCloseButton: NSButton {
  private var hoverTrackingArea: NSTrackingArea?

  override init(frame frameRect: NSRect) {
    super.init(frame: frameRect)
    wantsLayer = true
    layer?.cornerRadius = 5
    layer?.cornerCurve = .continuous
  }

  @available(*, unavailable)
  required init?(coder: NSCoder) {
    fatalError("init(coder:) has not been implemented")
  }

  override func updateTrackingAreas() {
    super.updateTrackingAreas()
    if let hoverTrackingArea {
      removeTrackingArea(hoverTrackingArea)
    }
    let area = NSTrackingArea(
      rect: .zero,
      options: [.activeInKeyWindow, .inVisibleRect, .mouseEnteredAndExited],
      owner: self
    )
    addTrackingArea(area)
    hoverTrackingArea = area
    needsDisplay = true
  }

  override func mouseEntered(with event: NSEvent) {
    super.mouseEntered(with: event)
    needsDisplay = true
  }

  override func mouseExited(with event: NSEvent) {
    super.mouseExited(with: event)
    needsDisplay = true
  }

  override func draw(_ dirtyRect: NSRect) {
    let isDark = effectiveAppearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
    let isHovered = window.map {
      $0.isKeyWindow && bounds.contains(convert($0.mouseLocationOutsideOfEventStream, from: nil))
    } ?? false
    let opacity: CGFloat = isHighlighted ? (isDark ? 0.16 : 0.13)
      : (isHovered ? (isDark ? 0.10 : 0.08) : 0)
    if let layer {
      SidebarNativeLayerUpdates.setBackgroundColor(
        (isDark ? NSColor.white : NSColor.black).withAlphaComponent(opacity).cgColor,
        on: layer
      )
    }
    super.draw(dirtyRect)
  }
}

@MainActor
private final class SidebarNativeComposeActivityView: NSView {
  enum Mode {
    case text
    case indicator
  }

  var visibilityChanged: (() -> Void)?
  private let indicatorView = SidebarNativeComposeIndicatorView()
  private let label = SidebarNativeTextField()
  private var activityState: ComposeActionActivityState?
  private var preview = ""
  private var mode = Mode.text
  private var dimmed = false
  private var allowsAnimations = true
  private var lastPresentation: ComposeActionPresentation?
  private var hasAppliedPresentation = false
  private(set) var isActivityVisible = false

  var fittingWidth: CGFloat {
    layoutSubtreeIfNeeded()
    let indicatorWidth: CGFloat = isActivityVisible ? 16 : 0
    let indicatorSpacing: CGFloat = indicatorWidth > 0 ? 5 : 0
    return indicatorWidth + indicatorSpacing + ceil(label.intrinsicContentSize.width)
  }

  override var isFlipped: Bool { true }

  override init(frame frameRect: NSRect) {
    super.init(frame: frameRect)
    wantsLayer = true
    clipsToBounds = true
    addSubview(indicatorView)
    addSubview(label)
    label.font = .systemFont(ofSize: SidebarNativeChatRowMetrics.previewFontSize)
    label.textColor = Theme.sidebarPreviewTextColor
    setAccessibilityElement(false)
    setAccessibilityHidden(true)
  }

  @available(*, unavailable)
  required init?(coder: NSCoder) {
    fatalError("init(coder:) has not been implemented")
  }

  func configure(
    peer: Peer,
    preview: String,
    showsText: Bool,
    dimmed: Bool = false,
    animatesChanges: Bool
  ) {
    activityState = ComposeActions.shared.activityState(for: peer)
    self.preview = preview
    mode = showsText ? .text : .indicator
    self.dimmed = dimmed
    allowsAnimations = animatesChanges
    hasAppliedPresentation = false
    indicatorView.refreshColor()
    needsLayout = true
  }

  override func prepareForReuse() {
    super.prepareForReuse()
    activityState = nil
    lastPresentation = nil
    hasAppliedPresentation = false
    preview = ""
    isActivityVisible = false
    indicatorView.configure(nil)
    label.stringValue = ""
  }

  override func layout() {
    super.layout()
    // Inline opts AppKit into Observation tracking on macOS 15. Reading the
    // per-peer leaf here invalidates only this reusable row when activity changes.
    let presentation = activityState?.presentation
    if !hasAppliedPresentation || presentation != lastPresentation {
      apply(presentation)
    }
    let indicatorWidth: CGFloat = isActivityVisible ? 16 : 0
    indicatorView.frame = CGRect(x: 0, y: max((bounds.height - 12) / 2, 0), width: indicatorWidth, height: 12)
    label.frame = CGRect(
      x: indicatorWidth > 0 ? indicatorWidth + 5 : 0,
      y: 0,
      width: max(bounds.width - indicatorWidth - (indicatorWidth > 0 ? 5 : 0), 0),
      height: bounds.height
    )
  }

  override func hitTest(_: NSPoint) -> NSView? {
    nil
  }

  private func apply(_ presentation: ComposeActionPresentation?) {
    let wasVisible = isActivityVisible
    let previousPresentation = lastPresentation
    lastPresentation = presentation
    hasAppliedPresentation = true
    let supported = presentation.flatMap { value in
      ComposeActionAnimationInventory.animation(for: value.action).map { _ in value }
    }
    isActivityVisible = supported != nil
    indicatorView.configure(supported?.action)
    switch mode {
    case .text:
      label.stringValue = supported?.text ?? preview
      label.textColor = if supported != nil {
        Theme.accentColor
      } else if dimmed {
        Theme.sidebarInactivePreviewTextColor
      } else {
        Theme.sidebarPreviewTextColor
      }
      label.isHidden = false
    case .indicator:
      label.stringValue = ""
      label.isHidden = true
    }
    setAccessibilityLabel(supported?.text)
    if wasVisible != isActivityVisible {
      visibilityChanged?()
    }
    // A fade snapshots the layer, so skip it on row refreshes that keep the same activity.
    guard allowsAnimations,
          !(isActivityVisible && presentation == previousPresentation),
          !NSWorkspace.shared.accessibilityDisplayShouldReduceMotion
    else { return }
    let transition = CATransition()
    transition.type = .fade
    transition.duration = 0.18
    layer?.add(transition, forKey: "sidebar-compose-swap")
  }
}

@MainActor
private final class SidebarNativeComposeIndicatorView: NSView {
  private var action: ApiComposeAction?
  private var indicatorLayers: [CAShapeLayer] = []
  // Sending glyphs are drawn shapes, not layer pulses; they share SwiftUI's drawing.
  private let sendingGlyph = SendingActivityGlyphView()

  override var isFlipped: Bool { true }

  override init(frame frameRect: NSRect) {
    super.init(frame: frameRect)
    wantsLayer = true
    sendingGlyph.isHidden = true
    addSubview(sendingGlyph)
  }

  @available(*, unavailable)
  required init?(coder: NSCoder) {
    fatalError("init(coder:) has not been implemented")
  }

  func configure(_ action: ApiComposeAction?) {
    guard self.action != action else { return }
    self.action = action
    rebuildLayers()
  }

  func refreshColor() {
    sendingGlyph.color = Theme.accentColor
    indicatorLayers.forEach {
      if action == .working {
        $0.strokeColor = Theme.accentColor.cgColor
      } else {
        $0.fillColor = Theme.accentColor.cgColor
      }
    }
  }

  override func layout() {
    super.layout()
    layoutIndicatorLayers()
  }

  // Layer animations don't reliably survive a detached view, so restart them on return.
  override func viewDidMoveToWindow() {
    super.viewDidMoveToWindow()
    guard window != nil, action != nil else { return }
    rebuildLayers()
  }

  private func rebuildLayers() {
    indicatorLayers.forEach { $0.removeFromSuperlayer() }
    indicatorLayers.removeAll()
    let kind = action.flatMap(ComposeActionAnimationInventory.animation(for:))
    if case let .sending(glyph) = kind {
      sendingGlyph.color = Theme.accentColor
      sendingGlyph.kind = glyph
      sendingGlyph.isHidden = false
    } else {
      sendingGlyph.kind = nil
      sendingGlyph.isHidden = true
    }
    guard let kind else { return }

    let count = switch kind {
    case .typing, .recordingVoice:
      3
    case .working:
      1
    case .sending:
      0
    }
    for index in 0 ..< count {
      let shape = CAShapeLayer()
      SidebarNativeLayerUpdates.disableImplicitAnimations(on: shape)
      if kind == .working {
        shape.fillColor = nil
        shape.strokeColor = Theme.accentColor.cgColor
        shape.lineWidth = 1.25
        shape.lineCap = .round
        shape.strokeStart = 0.16
        shape.strokeEnd = 0.86
      } else {
        shape.fillColor = Theme.accentColor.cgColor
      }
      layer?.addSublayer(shape)
      indicatorLayers.append(shape)
      guard !NSWorkspace.shared.accessibilityDisplayShouldReduceMotion else { continue }
      if kind == .working {
        let rotation = CABasicAnimation(keyPath: "transform.rotation.z")
        rotation.fromValue = 0
        rotation.toValue = Double.pi * 2
        rotation.duration = 0.8
        rotation.repeatCount = .infinity
        rotation.isRemovedOnCompletion = false
        shape.add(rotation, forKey: "sidebar-working-spin")
        continue
      }
      let animation = CABasicAnimation(keyPath: kind == .typing ? "transform.translation.y" : "transform.scale.y")
      animation.fromValue = kind == .typing ? 0 : 0.45
      animation.toValue = kind == .typing ? -2 : 1
      // Autoreversed, so typing and voice match the 0.74s cycle of the shared indicators.
      animation.duration = 0.37
      animation.timingFunction = CAMediaTimingFunction(name: .easeInEaseOut)
      animation.autoreverses = true
      animation.repeatCount = .infinity
      animation.isRemovedOnCompletion = false
      animation.beginTime = CACurrentMediaTime() + Double(index) * (kind == .recordingVoice ? 0.25 : 0.1)
      shape.add(animation, forKey: "sidebar-compose-pulse")
    }
    layoutIndicatorLayers()
    needsLayout = true
  }

  private func layoutIndicatorLayers() {
    sendingGlyph.frame = CGRect(x: 0, y: bounds.midY - 6, width: 16, height: 12)
    guard let action,
          let kind = ComposeActionAnimationInventory.animation(for: action)
    else { return }
    switch kind {
    case .working:
      guard let shape = indicatorLayers.first else { return }
      shape.frame = CGRect(x: bounds.midX - 5, y: bounds.midY - 5, width: 10, height: 10)
      shape.path = CGPath(ellipseIn: CGRect(x: 0.625, y: 0.625, width: 8.75, height: 8.75), transform: nil)
    case .typing:
      for (index, shape) in indicatorLayers.enumerated() {
        let rect = CGRect(x: CGFloat(index) * 5, y: bounds.midY - 1.5, width: 3, height: 3)
        shape.frame = rect
        shape.path = CGPath(ellipseIn: CGRect(origin: .zero, size: rect.size), transform: nil)
      }
    case .sending:
      break
    case .recordingVoice:
      for (index, shape) in indicatorLayers.enumerated() {
        let height = CGFloat(5 + index * 3)
        let rect = CGRect(x: CGFloat(index) * 4.5, y: bounds.midY - height / 2, width: 2.2, height: height)
        shape.frame = rect
        shape.path = CGPath(
          roundedRect: CGRect(origin: .zero, size: rect.size),
          cornerWidth: 1.1,
          cornerHeight: 1.1,
          transform: nil
        )
      }
    }
  }
}

@MainActor
private final class SidebarNativeIdentityView: NSView {
  private let hostedView = SidebarNativeHostedVisualView()

  override var isFlipped: Bool { true }

  override init(frame frameRect: NSRect) {
    super.init(frame: frameRect)
    addSubview(hostedView)
    setAccessibilityElement(false)
    setAccessibilityHidden(true)
  }

  @available(*, unavailable)
  required init?(coder: NSCoder) {
    fatalError("init(coder:) has not been implemented")
  }

  func configure(
    identity: ChatListIdentityDescriptor?,
    size: CGFloat,
    hasBackgroundShape: Bool
  ) {
    hostedView.configure {
      SidebarChatIdentityIcon(
        identity: identity,
        size: size,
        shape: hasBackgroundShape ? .circle : .none
      )
      .equatable()
      .frame(width: size, height: size)
    }
    needsLayout = true
  }

  func configure(user: SidebarNativeRowConfiguration.Avatar, size: CGFloat) {
    hostedView.configure {
      UserAvatar(
        userID: user.userID,
        firstName: user.firstName,
        lastName: user.lastName,
        email: user.email,
        username: user.username,
        stableAvatarIdentity: user.stableAvatarIdentity,
        profilePhotoID: user.profilePhotoID,
        strippedThumb: user.profileStrippedThumb,
        photoTransparent: user.profilePhotoTransparent,
        remoteURL: user.remoteURL,
        localURL: user.localURL,
        size: size
      )
      .equatable()
      .frame(width: size, height: size)
    }
    needsLayout = true
  }

  override func prepareForReuse() {
    super.prepareForReuse()
    hostedView.prepareForReuse()
  }

  override func layout() {
    super.layout()
    hostedView.frame = bounds
  }

  override func hitTest(_: NSPoint) -> NSView? {
    nil
  }
}

private extension SidebarNativeCloseButton {
  /// The hover + that starts a thread from a sidebar row.
  func configureSidebarPlus(label: String, target: AnyObject, action: Selector) {
    title = ""
    image = NSImage(systemSymbolName: "plus", accessibilityDescription: label)
    symbolConfiguration = .init(pointSize: 11, weight: .regular)
    imagePosition = .imageOnly
    controlSize = .small
    isBordered = false
    contentTintColor = .secondaryLabelColor
    self.target = target
    self.action = action
    setAccessibilityLabel(label)
    isHidden = true
  }
}
