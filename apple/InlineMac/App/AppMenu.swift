import AppKit
import Auth
import InlineCLIInstaller
import InlineKit
import InlineUI
import MacDevtools
import MacTheme
import Observation
import SwiftUI

extension Notification.Name {
  static let toggleSidebar = Notification.Name("toggleSidebar")
  static let quickSearchVisibilityChanged = Notification.Name("quickSearchVisibilityChanged")
  static let renameThread = Notification.Name("renameThread")
  static let switchToInbox = Notification.Name("switchToInbox")
  static let prevChat = Notification.Name("prevChat")
  static let nextChat = Notification.Name("nextChat")
}

@MainActor
final class AppMenu: NSObject {
  static let shared = AppMenu()
  private let mainMenu = NSMenu()
  private var dependencies: AppDependencies?
  private weak var undoMenuItem: NSMenuItem?
  private weak var redoMenuItem: NSMenuItem?
  private weak var cliInstallerMenuItem: NSMenuItem?
  private var cliInstallerMenuItemEnabled = true
  private weak var tabBarMenuItem: NSMenuItem?
  private weak var closeWindowMenuItem: NSMenuItem?
  private weak var spaceMenu: NSMenu?
  private weak var filesMenuItem: NSMenuItem?
  private var chatMenuItems: [ChatMenuCommand: NSMenuItem] = [:]
  private var isPresentingLogoutConfirmation = false
#if SPARKLE
  private weak var updateMenuItem: NSMenuItem?
  private var updateMenuItemEnabled = true
#if DEBUG
  private var lastAppliedUpdatePhase: SoftwareUpdatePhase?
#endif
#endif

  override private init() {
    super.init()
  }

  @MainActor func setupMainMenu(dependencies: AppDependencies) {
    self.dependencies = dependencies
    mainMenu.removeAllItems()
    chatMenuItems.removeAll()

    setupApplicationMenu()
    setupFileMenu()
    setupEditMenu()
    setupFormatMenu()
    setupViewMenu()
    setupChatMenu()
    setupSpaceMenu()
    setupWindowMenu()
    setupHelpMenu()

    // Install the completed menu so AppKit can add its native Edit commands,
    // including Emoji & Symbols with the user's macOS keyboard shortcut.
    NSApp.mainMenu = mainMenu
  }

  @MainActor private func setupApplicationMenu() {
    let appMenu = NSMenu()
    let appName = ProcessInfo.processInfo.processName

    let appMenuItem = NSMenuItem(title: appName, action: nil, keyEquivalent: "")
    appMenuItem.submenu = appMenu
    mainMenu.addItem(appMenuItem)

    appMenu.addItem(
      withTitle: String(localized: "About \(appName)"),
      action: #selector(NSApplication.orderFrontStandardAboutPanel(_:)),
      keyEquivalent: ""
    )

#if SPARKLE
    let checkForUpdatesMenuItem = NSMenuItem(
      title: String(localized: "Check for Updates…"),
      action: #selector(handleUpdateMenuAction(_:)),
      keyEquivalent: ""
    )
    checkForUpdatesMenuItem.target = self
    checkForUpdatesMenuItem.image = NSImage(
      systemSymbolName: "arrow.triangle.2.circlepath",
      accessibilityDescription: nil
    )
    appMenu.addItem(checkForUpdatesMenuItem)
    updateMenuItem = checkForUpdatesMenuItem
    bindUpdateMenuItemState()
#endif

    appMenu.addItem(NSMenuItem.separator())

    let settingsMenuItem = NSMenuItem(
      title: String(localized: "Settings…"),
      action: #selector(showPreferences),
      keyEquivalent: ","
    )
    settingsMenuItem.target = self
    settingsMenuItem.image = NSImage(systemSymbolName: "gear", accessibilityDescription: nil)
    appMenu.addItem(settingsMenuItem)

    appMenu.addItem(NSMenuItem.separator())

    let installCLIMenuItem = NSMenuItem(
      title: String(localized: "Install Inline CLI…"),
      action: #selector(handleCLIInstallerMenuAction(_:)),
      keyEquivalent: ""
    )
    installCLIMenuItem.target = self
    installCLIMenuItem.image = NSImage(
      systemSymbolName: "terminal",
      accessibilityDescription: nil
    )
    appMenu.addItem(installCLIMenuItem)
    cliInstallerMenuItem = installCLIMenuItem
    bindCLIInstallerMenuItemState()

    let setupAgentMenuItem = NSMenuItem(
      title: String(localized: "Set Up an Agent…"),
      action: #selector(handleAgentSetupMenuAction(_:)),
      keyEquivalent: ""
    )
    setupAgentMenuItem.target = self
    setupAgentMenuItem.image = NSImage(
      systemSymbolName: "cpu",
      accessibilityDescription: nil
    )
    appMenu.addItem(setupAgentMenuItem)

    appMenu.addItem(NSMenuItem.separator())

    let servicesMenu = NSMenu()
    let servicesMenuItem = NSMenuItem(title: String(localized: "Services"), action: nil, keyEquivalent: "")
    servicesMenuItem.submenu = servicesMenu
    appMenu.addItem(servicesMenuItem)
    NSApp.servicesMenu = servicesMenu

    let logoutMenuItem = NSMenuItem(
      title: String(localized: "Log Out…"),
      action: #selector(logOut(_:)),
      keyEquivalent: ""
    )
    logoutMenuItem.target = self
    logoutMenuItem.image = NSImage(
      systemSymbolName: "rectangle.portrait.and.arrow.right",
      accessibilityDescription: nil
    )
    appMenu.addItem(logoutMenuItem)

    appMenu.addItem(NSMenuItem.separator())

    appMenu.addItem(
      withTitle: String(localized: "Hide \(appName)"),
      action: #selector(NSApplication.hide(_:)),
      keyEquivalent: "h"
    )

    let hideOthersItem = NSMenuItem(
      title: String(localized: "Hide Others"),
      action: #selector(NSApplication.hideOtherApplications(_:)),
      keyEquivalent: "h"
    )
    hideOthersItem.keyEquivalentModifierMask = [.command, .option]
    appMenu.addItem(hideOthersItem)

    appMenu.addItem(
      withTitle: String(localized: "Show All"),
      action: #selector(NSApplication.unhideAllApplications(_:)),
      keyEquivalent: ""
    )

    appMenu.addItem(NSMenuItem.separator())

    appMenu.addItem(
      withTitle: String(localized: "Quit \(appName)"),
      action: #selector(NSApplication.terminate(_:)),
      keyEquivalent: "q"
    )
  }

  private func setupFileMenu() {
    let fileMenu = NSMenu(title: String(localized: "File"))
    let fileMenuItem = NSMenuItem(title: String(localized: "File"), action: nil, keyEquivalent: "")
    fileMenuItem.submenu = fileMenu
    mainMenu.addItem(fileMenuItem)

    let newThreadItem = NSMenuItem(
      title: String(localized: "New Thread"),
      action: #selector(newThread(_:)),
      keyEquivalent: "n"
    )
    newThreadItem.target = self
    newThreadItem.image = NSImage(systemSymbolName: "square.and.pencil", accessibilityDescription: nil)
    fileMenu.addItem(newThreadItem)

    let newWindowItem = NSMenuItem(
      title: String(localized: "New Window"),
      action: #selector(newWindow(_:)),
      keyEquivalent: "n"
    )
    newWindowItem.keyEquivalentModifierMask = [.command, .shift]
    newWindowItem.target = self
    newWindowItem.image = NSImage(systemSymbolName: "macwindow", accessibilityDescription: nil)
    fileMenu.addItem(newWindowItem)

    let newTabItem = NSMenuItem(
      title: String(localized: "New Tab"),
      action: #selector(newTab(_:)),
      keyEquivalent: "t"
    )
    newTabItem.target = self
    newTabItem.image = NSImage(systemSymbolName: "plus.square.on.square", accessibilityDescription: nil)
    fileMenu.addItem(newTabItem)

    fileMenu.addItem(NSMenuItem.separator())

    let closeItem = NSMenuItem(
      title: String(localized: "Close Window"),
      action: #selector(NSWindow.performClose(_:)),
      keyEquivalent: "w"
    )
    fileMenu.addItem(closeItem)
    closeWindowMenuItem = closeItem
  }

  private func setupEditMenu() {
    let editMenu = NSMenu(title: String(localized: "Edit"))
    let editMenuItem = NSMenuItem(title: String(localized: "Edit"), action: nil, keyEquivalent: "")
    editMenuItem.submenu = editMenu
    mainMenu.addItem(editMenuItem)

    // Undo/Redo
    let undoItem = NSMenuItem(
      title: String(localized: "Undo"),
      action: #selector(performUndo(_:)),
      keyEquivalent: "z"
    )
    undoItem.target = self
    editMenu.addItem(undoItem)
    undoMenuItem = undoItem

    let redoItem = NSMenuItem(
      title: String(localized: "Redo"),
      action: #selector(performRedo(_:)),
      keyEquivalent: "Z"
    )
    redoItem.target = self
    editMenu.addItem(redoItem)
    redoMenuItem = redoItem

    editMenu.addItem(NSMenuItem.separator())

    // Cut/Copy/Paste
    editMenu.addItem(
      withTitle: String(localized: "Cut"),
      action: #selector(NSText.cut(_:)),
      keyEquivalent: "x"
    )
    editMenu.addItem(
      withTitle: String(localized: "Copy"),
      action: #selector(NSText.copy(_:)),
      keyEquivalent: "c"
    )
    editMenu.addItem(
      withTitle: String(localized: "Paste"),
      action: #selector(NSText.paste(_:)),
      keyEquivalent: "v"
    )
    let pasteAndMatchStyleItem = NSMenuItem(
      title: String(localized: "Paste and Match Style"),
      action: #selector(NSTextView.pasteAsPlainText(_:)),
      keyEquivalent: "v"
    )
    pasteAndMatchStyleItem.keyEquivalentModifierMask = [.command, .option, .shift]
    editMenu.addItem(pasteAndMatchStyleItem)
    // No key equivalent: as a menu shortcut ⌘⌫ would be claimed here and never
    // reach text views, where it deletes to the start of the line.
    editMenu.addItem(
      withTitle: String(localized: "Delete"),
      action: #selector(NSText.delete(_:)),
      keyEquivalent: ""
    )
    editMenu.addItem(
      withTitle: String(localized: "Select All"),
      action: #selector(NSText.selectAll(_:)),
      keyEquivalent: "a"
    )
    editMenu.addItem(NSMenuItem.separator())

    // Find
    let findMenu = NSMenu(title: String(localized: "Find"))
    let findMenuItem = NSMenuItem(title: String(localized: "Find"), action: nil, keyEquivalent: "")
    findMenuItem.submenu = findMenu
    editMenu.addItem(findMenuItem)

    // Chat views answer these through the responder chain; nothing else in the app uses
    // NSTextFinder, whose untagged items were inert.
    findMenu.addItem(
      withTitle: String(localized: "Find…"),
      action: #selector(InChatSearchMenuActions.showInChatSearch(_:)),
      keyEquivalent: "f"
    )
    findMenu.addItem(
      withTitle: String(localized: "Find Next"),
      action: #selector(InChatSearchMenuActions.findNextInChat(_:)),
      keyEquivalent: "g"
    )
    findMenu.addItem(
      withTitle: String(localized: "Find Previous"),
      action: #selector(InChatSearchMenuActions.findPreviousInChat(_:)),
      keyEquivalent: "G"
    )
    findMenu.addItem(
      withTitle: String(localized: "Use Selection for Find"),
      action: #selector(NSResponder.performTextFinderAction(_:)),
      keyEquivalent: "e"
    )
    findMenu.addItem(
      withTitle: String(localized: "Jump to Selection"),
      action: #selector(NSResponder.centerSelectionInVisibleArea(_:)),
      keyEquivalent: "j"
    )

    editMenu.addItem(NSMenuItem.separator())

    // Spelling and Grammar
    let spellingMenu = NSMenu(title: String(localized: "Spelling"))
    let spellingMenuItem = NSMenuItem(
      title: String(localized: "Spelling and Grammar"),
      action: nil,
      keyEquivalent: ""
    )
    spellingMenuItem.submenu = spellingMenu
    editMenu.addItem(spellingMenuItem)

    spellingMenu.addItem(
      withTitle: String(localized: "Show Spelling and Grammar"),
      action: #selector(NSText.showGuessPanel(_:)),
      keyEquivalent: ":"
    )
    spellingMenu.addItem(
      withTitle: String(localized: "Check Document Now"),
      action: #selector(NSText.checkSpelling(_:)),
      keyEquivalent: ";"
    )

    spellingMenu.addItem(NSMenuItem.separator())

    spellingMenu.addItem(
      withTitle: String(localized: "Check Spelling While Typing"),
      action: #selector(NSTextView.toggleContinuousSpellChecking(_:)),
      keyEquivalent: ""
    )
    spellingMenu.addItem(
      withTitle: String(localized: "Check Grammar With Spelling"),
      action: #selector(NSTextView.toggleGrammarChecking(_:)),
      keyEquivalent: ""
    )
    spellingMenu.addItem(
      withTitle: String(localized: "Correct Spelling Automatically"),
      action: #selector(NSTextView.toggleAutomaticSpellingCorrection(_:)),
      keyEquivalent: ""
    )

    // Substitutions
    let substitutionsMenu = NSMenu(title: String(localized: "Substitutions"))
    let substitutionsMenuItem = NSMenuItem(
      title: String(localized: "Substitutions"),
      action: nil,
      keyEquivalent: ""
    )
    substitutionsMenuItem.submenu = substitutionsMenu
    editMenu.addItem(substitutionsMenuItem)

    substitutionsMenu.addItem(
      withTitle: String(localized: "Show Substitutions"),
      action: #selector(NSTextView.orderFrontSubstitutionsPanel(_:)),
      keyEquivalent: ""
    )

    substitutionsMenu.addItem(NSMenuItem.separator())

    substitutionsMenu.addItem(
      withTitle: String(localized: "Smart Copy/Paste"),
      action: #selector(NSTextView.toggleSmartInsertDelete(_:)),
      keyEquivalent: ""
    )
    substitutionsMenu.addItem(
      withTitle: String(localized: "Smart Quotes"),
      action: #selector(NSTextView.toggleAutomaticQuoteSubstitution(_:)),
      keyEquivalent: ""
    )
    substitutionsMenu.addItem(
      withTitle: String(localized: "Smart Dashes"),
      action: #selector(NSTextView.toggleAutomaticDashSubstitution(_:)),
      keyEquivalent: ""
    )
    substitutionsMenu.addItem(
      withTitle: String(localized: "Smart Links"),
      action: #selector(NSTextView.toggleAutomaticLinkDetection(_:)),
      keyEquivalent: ""
    )
    substitutionsMenu.addItem(
      withTitle: String(localized: "Text Replacement"),
      action: #selector(NSTextView.toggleAutomaticTextReplacement(_:)),
      keyEquivalent: ""
    )

    // Transformations
    let transformationsMenu = NSMenu(title: String(localized: "Transformations"))
    let transformationsMenuItem = NSMenuItem(
      title: String(localized: "Transformations"),
      action: nil,
      keyEquivalent: ""
    )
    transformationsMenuItem.submenu = transformationsMenu
    editMenu.addItem(transformationsMenuItem)

    transformationsMenu.addItem(
      withTitle: String(localized: "Make Upper Case"),
      action: #selector(NSResponder.uppercaseWord(_:)),
      keyEquivalent: ""
    )
    transformationsMenu.addItem(
      withTitle: String(localized: "Make Lower Case"),
      action: #selector(NSResponder.lowercaseWord(_:)),
      keyEquivalent: ""
    )
    transformationsMenu.addItem(
      withTitle: String(localized: "Capitalize"),
      action: #selector(NSResponder.capitalizeWord(_:)),
      keyEquivalent: ""
    )

    if #available(macOS 15.2, *) {
      let writingToolsItems = NSMenuItem.writingToolsItems
      if !writingToolsItems.isEmpty {
        editMenu.addItem(NSMenuItem.separator())
        writingToolsItems.forEach { editMenu.addItem($0) }
      }
    }

    editMenu.addItem(NSMenuItem.separator())

    let speechMenu = NSMenu(title: String(localized: "Speech"))
    let speechMenuItem = NSMenuItem(title: String(localized: "Speech"), action: nil, keyEquivalent: "")
    speechMenuItem.submenu = speechMenu
    editMenu.addItem(speechMenuItem)

    speechMenu.addItem(
      withTitle: String(localized: "Start Speaking"),
      action: Selector(("startSpeaking:")),
      keyEquivalent: ""
    )
    speechMenu.addItem(
      withTitle: String(localized: "Stop Speaking"),
      action: Selector(("stopSpeaking:")),
      keyEquivalent: ""
    )

    // AppKit supplies Dictation and Emoji & Symbols when the completed main
    // menu is installed. Keep their shortcut and responder routing native.
  }

  private func setupFormatMenu() {
    let formatMenu = NSMenu(title: String(localized: "Format"))
    let formatMenuItem = NSMenuItem(title: String(localized: "Format"), action: nil, keyEquivalent: "")
    formatMenuItem.identifier = NSUserInterfaceItemIdentifier("menu.format")
    formatMenuItem.submenu = formatMenu
    mainMenu.addItem(formatMenuItem)

    formatMenu.addItem(
      withTitle: String(localized: "Bold"),
      action: #selector(ComposeNSTextView.toggleBold(_:)),
      keyEquivalent: "b"
    )
    formatMenu.addItem(
      withTitle: String(localized: "Italic"),
      action: #selector(ComposeNSTextView.toggleItalic(_:)),
      keyEquivalent: "i"
    )

    formatMenu.addItem(withTitle: String(localized: "Underline"), action: #selector(ComposeNSTextView.toggleUnderline(_:)), keyEquivalent: "u")
    formatMenu.addItem(withTitle: String(localized: "Strikethrough"), action: #selector(ComposeNSTextView.toggleStrikethrough(_:)), keyEquivalent: "")
    formatMenu.addItem(withTitle: String(localized: "Highlight"), action: #selector(ComposeNSTextView.toggleHighlight(_:)), keyEquivalent: "")

    let inlineCodeItem = NSMenuItem(
      title: String(localized: "Inline Code"),
      action: #selector(ComposeNSTextView.toggleInlineCode(_:)),
      keyEquivalent: "c"
    )
    inlineCodeItem.keyEquivalentModifierMask = [.command, .shift]
    formatMenu.addItem(inlineCodeItem)

    formatMenu.addItem(NSMenuItem.separator())
    formatMenu.addItem(
      withTitle: String(localized: "Add Link…"),
      action: #selector(ComposeNSTextView.makeLink(_:)),
      keyEquivalent: ""
    )
  }

  private func setupViewMenu() {
    let viewMenu = NSMenu(title: String(localized: "View"))
    let viewMenuItem = NSMenuItem(title: String(localized: "View"), action: nil, keyEquivalent: "")
    viewMenuItem.submenu = viewMenu
    mainMenu.addItem(viewMenuItem)

    let quickSearchItem = NSMenuItem(
      title: String(localized: "Quick Search"),
      action: #selector(toggleQuickSearch(_:)),
      keyEquivalent: "k"
    )
    quickSearchItem.keyEquivalentModifierMask = [.command]
    quickSearchItem.target = self
    quickSearchItem.image = NSImage(systemSymbolName: "magnifyingglass", accessibilityDescription: nil)
    viewMenu.addItem(quickSearchItem)

    let toggleSidebarItem = NSMenuItem(
      title: String(localized: "Toggle Sidebar"),
      action: #selector(toggleSidebar(_:)),
      keyEquivalent: "s"
    )
    toggleSidebarItem.keyEquivalentModifierMask = [.command]
    toggleSidebarItem.target = self
    toggleSidebarItem.image = NSImage(systemSymbolName: "sidebar.left", accessibilityDescription: nil)
    viewMenu.addItem(toggleSidebarItem)

    let tabStripItem = NSMenuItem(
      title: String(localized: "Show Tab Bar"),
      action: #selector(toggleNativeTabBar(_:)),
      keyEquivalent: "s"
    )
    tabStripItem.keyEquivalentModifierMask = [.command, .shift]
    tabStripItem.target = self
    tabStripItem.state = activeWindow()?.tabGroup?.isTabBarVisible == true ? .on : .off
    tabStripItem.image = NSImage(
      systemSymbolName: "rectangle.topthird.inset.filled",
      accessibilityDescription: nil
    )
    viewMenu.addItem(tabStripItem)
    tabBarMenuItem = tabStripItem

    let showAllTabsItem = NSMenuItem(
      title: String(localized: "Show All Tabs"),
      action: #selector(showAllTabs(_:)),
      keyEquivalent: "\\"
    )
    showAllTabsItem.keyEquivalentModifierMask = [.command, .shift]
    showAllTabsItem.target = self
    showAllTabsItem.image = NSImage(systemSymbolName: "square.grid.2x2", accessibilityDescription: nil)
    viewMenu.addItem(showAllTabsItem)

    viewMenu.addItem(NSMenuItem.separator())

    // ⌃⌘F per the HIG; plain ⌘F belongs to Edit > Find, which is matched first.
    let fullScreenItem = viewMenu.addItem(
      withTitle: String(localized: "Toggle Full Screen"),
      action: #selector(NSWindow.toggleFullScreen(_:)),
      keyEquivalent: "f"
    )
    fullScreenItem.keyEquivalentModifierMask = [.control, .command]

    viewMenu.addItem(NSMenuItem.separator())

    setupTextSizeMenuItems(in: viewMenu)

    viewMenu.addItem(NSMenuItem.separator())

    setupViewPreferenceMenus(in: viewMenu)

    viewMenu.addItem(NSMenuItem.separator())

    let backItem = NSMenuItem(
      title: String(localized: "Back"),
      action: #selector(goBack(_:)),
      keyEquivalent: "["
    )
    backItem.keyEquivalentModifierMask = [.command]
    backItem.target = self
    backItem.image = NSImage(systemSymbolName: "chevron.left", accessibilityDescription: nil)
    viewMenu.addItem(backItem)

    let forwardItem = NSMenuItem(
      title: String(localized: "Forward"),
      action: #selector(goForward(_:)),
      keyEquivalent: "]"
    )
    forwardItem.keyEquivalentModifierMask = [.command]
    forwardItem.target = self
    forwardItem.image = NSImage(systemSymbolName: "chevron.right", accessibilityDescription: nil)
    viewMenu.addItem(forwardItem)

  }

  /// Message text size, named and bound like Messages and Mail.
  private func setupTextSizeMenuItems(in menu: NSMenu) {
    let normalItem = NSMenuItem(
      title: String(localized: "Make Text Normal Size"),
      action: #selector(makeTextNormalSize(_:)),
      keyEquivalent: "0"
    )
    normalItem.keyEquivalentModifierMask = [.command]
    normalItem.target = self
    menu.addItem(normalItem)

    let biggerItem = NSMenuItem(
      title: String(localized: "Make Text Bigger"),
      action: #selector(makeTextBigger(_:)),
      keyEquivalent: "+"
    )
    biggerItem.keyEquivalentModifierMask = [.command]
    biggerItem.target = self
    biggerItem.image = NSImage(systemSymbolName: "textformat.size.larger", accessibilityDescription: nil)
    menu.addItem(biggerItem)

    // ⌘= is the unshifted ⌘+ on most layouts; keep it working without showing a duplicate.
    let biggerUnshiftedItem = NSMenuItem(
      title: String(localized: "Make Text Bigger"),
      action: #selector(makeTextBigger(_:)),
      keyEquivalent: "="
    )
    biggerUnshiftedItem.keyEquivalentModifierMask = [.command]
    biggerUnshiftedItem.target = self
    biggerUnshiftedItem.isHidden = true
    biggerUnshiftedItem.allowsKeyEquivalentWhenHidden = true
    menu.addItem(biggerUnshiftedItem)

    let smallerItem = NSMenuItem(
      title: String(localized: "Make Text Smaller"),
      action: #selector(makeTextSmaller(_:)),
      keyEquivalent: "-"
    )
    smallerItem.keyEquivalentModifierMask = [.command]
    smallerItem.target = self
    smallerItem.image = NSImage(systemSymbolName: "textformat.size.smaller", accessibilityDescription: nil)
    menu.addItem(smallerItem)
  }

  @objc private func makeTextBigger(_ sender: Any?) {
    AppSettings.shared.increaseChatTextSize()
  }

  @objc private func makeTextSmaller(_ sender: Any?) {
    AppSettings.shared.decreaseChatTextSize()
  }

  @objc private func makeTextNormalSize(_ sender: Any?) {
    AppSettings.shared.resetChatTextSize()
  }

  private func setupViewPreferenceMenus(in menu: NSMenu) {
    menu.addItem(preferenceSubmenu(
      title: String(localized: "Appearance"),
      values: AppAppearance.pickerOrder,
      action: #selector(selectAppearance(_:)),
      itemTitle: \AppAppearance.title
    ))
    menu.addItem(preferenceSubmenu(
      title: String(localized: "Theme"),
      values: AppThemePreset.allCases,
      action: #selector(selectTheme(_:)),
      itemTitle: \AppThemePreset.title
    ))
    menu.addItem(preferenceSubmenu(
      title: String(localized: "Message Style"),
      values: MessageRenderStyle.allCases,
      action: #selector(selectMessageStyle(_:)),
      itemTitle: \MessageRenderStyle.title
    ))
    menu.addItem(togglePreferenceItem(
      title: String(localized: "Compact Toolbar"),
      action: #selector(toggleCompactToolbar(_:))
    ))
    menu.addItem(togglePreferenceItem(
      title: String(localized: "Sidebar Tint"),
      action: #selector(toggleSidebarTint(_:))
    ))

    menu.addItem(NSMenuItem.separator())

    menu.addItem(preferenceSubmenu(
      title: String(localized: "Sidebar View"),
      values: SidebarMode.allCases,
      action: #selector(selectSidebarMode(_:)),
      itemTitle: \SidebarMode.title
    ))
    menu.addItem(togglePreferenceItem(
      title: AppSettings.shared.showGridInSidebar
        ? String(localized: "Hide Grid in Sidebar")
        : String(localized: "Show Grid in Sidebar"),
      action: #selector(toggleGridInSidebar(_:))
    ))
    menu.addItem(preferenceSubmenu(
      title: String(localized: "Sidebar Item Size"),
      values: SidebarItemSize.allCases,
      action: #selector(selectSidebarItemSize(_:)),
      itemTitle: { String(localized: $0.title) }
    ))
    menu.addItem(preferenceSubmenu(
      title: String(localized: "Sidebar Sort"),
      values: SidebarSortMode.allCases,
      action: #selector(selectSidebarSort(_:)),
      itemTitle: \SidebarSortMode.title
    ))
    menu.addItem(sidebarCleanupSubmenu())
    menu.addItem(togglePreferenceItem(
      title: String(localized: "Open Reply Threads in Side Pane"),
      action: #selector(toggleReplyThreadSidePane(_:))
    ))
    menu.addItem(togglePreferenceItem(
      title: String(localized: "Show Dock Badge"),
      action: #selector(toggleDockBadge(_:))
    ))
  }

  private func preferenceSubmenu<Value>(
    title: String,
    values: [Value],
    action: Selector,
    itemTitle: (Value) -> String
  ) -> NSMenuItem {
    let submenu = NSMenu(title: title)
    for (index, value) in values.enumerated() {
      let item = NSMenuItem(title: itemTitle(value), action: action, keyEquivalent: "")
      item.target = self
      item.tag = index
      submenu.addItem(item)
    }
    let item = NSMenuItem(title: title, action: nil, keyEquivalent: "")
    item.submenu = submenu
    return item
  }

  private func togglePreferenceItem(title: String, action: Selector) -> NSMenuItem {
    let item = NSMenuItem(title: title, action: action, keyEquivalent: "")
    item.target = self
    return item
  }

  private func sidebarCleanupSubmenu() -> NSMenuItem {
    let submenu = NSMenu(title: String(localized: "Open Chats Cleanup"))
    let off = NSMenuItem(
      title: SidebarCleanupInterval.never.title,
      action: #selector(selectSidebarCleanupInterval(_:)),
      keyEquivalent: ""
    )
    off.target = self
    off.tag = SidebarCleanupInterval.allCases.firstIndex(of: .never) ?? 0
    submenu.addItem(off)
    submenu.addItem(NSMenuItem.separator())
    submenu.addItem(.sectionHeader(title: String(localized: "Close Open Chats After")))
    for (index, interval) in SidebarCleanupInterval.allCases.enumerated() where interval != .never {
      let item = NSMenuItem(
        title: interval.title,
        action: #selector(selectSidebarCleanupInterval(_:)),
        keyEquivalent: ""
      )
      item.target = self
      item.tag = index
      submenu.addItem(item)
    }
    let item = NSMenuItem(title: String(localized: "Open Chats Cleanup"), action: nil, keyEquivalent: "")
    item.submenu = submenu
    return item
  }

  private func setupSpaceMenu() {
    let menu = NSMenu(title: String(localized: "Space"))
    menu.delegate = self
    let item = NSMenuItem(title: String(localized: "Space"), action: nil, keyEquivalent: "")
    item.identifier = NSUserInterfaceItemIdentifier("menu.space")
    item.submenu = menu
    mainMenu.addItem(item)
    spaceMenu = menu
  }

  private func setupChatMenu() {
    let menu = NSMenu(title: String(localized: "Chat"))
    let item = NSMenuItem(title: String(localized: "Chat"), action: nil, keyEquivalent: "")
    item.identifier = NSUserInterfaceItemIdentifier("menu.chat")
    item.submenu = menu
    mainMenu.addItem(item)

    let commandGroups: [[ChatMenuCommand]] = [
      [.openNewTab, .openNewWindow],
      [.showInfo, .rename, .copyLink],
      [.toggleRead, .openInSidebar],
      [.toggleFollow, .togglePin, .toggleArchive],
    ]

    for (groupIndex, commands) in commandGroups.enumerated() {
      if groupIndex > 0 {
        menu.addItem(NSMenuItem.separator())
      }
      for command in commands {
        let commandItem = NSMenuItem(
          title: ChatMenuContext.placeholderTitle(for: command),
          action: #selector(performChatCommand(_:)),
          keyEquivalent: ""
        )
        commandItem.target = self
        commandItem.tag = command.rawValue
        commandItem.identifier = command.identifier
        if command == .copyLink {
          commandItem.keyEquivalent = "c"
          commandItem.keyEquivalentModifierMask = [.command, .option]
        }
        menu.addItem(commandItem)
        chatMenuItems[command] = commandItem
      }
    }

    menu.addItem(NSMenuItem.separator())

    let previous = NSMenuItem(
      title: String(localized: "Previous Chat"),
      action: #selector(prevChat(_:)),
      keyEquivalent: String(UnicodeScalar(NSEvent.SpecialKey.upArrow.rawValue)!)
    )
    previous.keyEquivalentModifierMask = [.option]
    previous.target = self
    menu.addItem(previous)

    let next = NSMenuItem(
      title: String(localized: "Next Chat"),
      action: #selector(nextChat(_:)),
      keyEquivalent: String(UnicodeScalar(NSEvent.SpecialKey.downArrow.rawValue)!)
    )
    next.keyEquivalentModifierMask = [.option]
    next.target = self
    menu.addItem(next)

    let previousUnread = NSMenuItem(
      title: String(localized: "Previous Unread Chat"),
      action: #selector(prevUnreadChat(_:)),
      keyEquivalent: String(UnicodeScalar(NSEvent.SpecialKey.upArrow.rawValue)!)
    )
    previousUnread.keyEquivalentModifierMask = [.option, .shift]
    previousUnread.target = self
    menu.addItem(previousUnread)

    let nextUnread = NSMenuItem(
      title: String(localized: "Next Unread Chat"),
      action: #selector(nextUnreadChat(_:)),
      keyEquivalent: String(UnicodeScalar(NSEvent.SpecialKey.downArrow.rawValue)!)
    )
    nextUnread.keyEquivalentModifierMask = [.option, .shift]
    nextUnread.target = self
    menu.addItem(nextUnread)
  }

  private func setupWindowMenu() {
    let windowMenu = NSMenu(title: String(localized: "Window"))
    windowMenu.delegate = self
    let windowMenuItem = NSMenuItem(title: String(localized: "Window"), action: nil, keyEquivalent: "")
    windowMenuItem.submenu = windowMenu
    mainMenu.addItem(windowMenuItem)

    windowMenu.addItem(
      withTitle: String(localized: "Minimize"),
      action: #selector(NSWindow.performMiniaturize(_:)),
      keyEquivalent: "m"
    )
    windowMenu.addItem(
      withTitle: String(localized: "Zoom"),
      action: #selector(NSWindow.performZoom(_:)),
      keyEquivalent: ""
    )

    let alwaysOnTopItem = NSMenuItem(
      title: String(localized: "Always on Top"),
      action: #selector(toggleAlwaysOnTop(_:)),
      keyEquivalent: "t"
    )
    alwaysOnTopItem.keyEquivalentModifierMask = [.command, .option]
    alwaysOnTopItem.target = self
    alwaysOnTopItem.image = NSImage(systemSymbolName: "pin", accessibilityDescription: nil)
    windowMenu.addItem(alwaysOnTopItem)

    windowMenu.addItem(NSMenuItem.separator())

    let filesItem = NSMenuItem(title: String(localized: "Files"), action: #selector(openFiles(_:)), keyEquivalent: "")
    filesItem.target = self
    filesItem.image = NSImage(systemSymbolName: "folder", accessibilityDescription: nil)
    filesItem.isHidden = !ExperimentalFeatureFlags.fileBrowserEnabled
    windowMenu.addItem(filesItem)
    filesMenuItem = filesItem

    let macDevtoolsItem = NSMenuItem(
      title: String(localized: "Open Devtools"),
      action: #selector(openMacDevtools(_:)),
      keyEquivalent: "d"
    )
    macDevtoolsItem.keyEquivalentModifierMask = [.command, .option]
    macDevtoolsItem.target = self
    macDevtoolsItem.image = NSImage(systemSymbolName: "ladybug", accessibilityDescription: nil)
    windowMenu.addItem(macDevtoolsItem)

    let devBarItem = NSMenuItem(
      title: String(localized: "Show Dev Bar"),
      action: #selector(toggleDevBar(_:)),
      keyEquivalent: "b"
    )
    devBarItem.keyEquivalentModifierMask = [.command, .option]
    devBarItem.target = self
    devBarItem.image = NSImage(systemSymbolName: "gauge.with.dots.needle.33percent", accessibilityDescription: nil)
    windowMenu.addItem(devBarItem)

#if DEBUG || DEBUG_BUILD
    let playgroundItem = NSMenuItem(
      title: String(localized: "Open Playground"),
      action: #selector(openDeveloperPlayground(_:)),
      keyEquivalent: "p"
    )
    playgroundItem.keyEquivalentModifierMask = [.command, .option]
    playgroundItem.target = self
    playgroundItem.image = NSImage(systemSymbolName: "square.grid.2x2", accessibilityDescription: nil)
    windowMenu.addItem(playgroundItem)
#endif

    windowMenu.addItem(NSMenuItem.separator())

    windowMenu.addItem(
      withTitle: String(localized: "Bring All to Front"),
      action: #selector(NSApplication.arrangeInFront(_:)),
      keyEquivalent: ""
    )

    NSApp.windowsMenu = windowMenu
  }

  private func setupHelpMenu() {
    let helpMenu = NSMenu(title: String(localized: "Help"))
    let helpMenuItem = NSMenuItem(title: String(localized: "Help"), action: nil, keyEquivalent: "")
    helpMenuItem.submenu = helpMenu
    mainMenu.addItem(helpMenuItem)

    let docsItem = NSMenuItem(
      title: String(localized: "Documentation"),
      action: #selector(openDocs(_:)),
      keyEquivalent: ""
    )
    docsItem.target = self
    docsItem.image = NSImage(systemSymbolName: "book.closed", accessibilityDescription: nil)
    helpMenu.addItem(docsItem)

    let whatsNewItem = NSMenuItem(
      title: String(localized: "What’s New"),
      action: #selector(openWhatsNew(_:)),
      keyEquivalent: ""
    )
    whatsNewItem.target = self
    whatsNewItem.image = NSImage(systemSymbolName: "sparkles", accessibilityDescription: nil)
    helpMenu.addItem(whatsNewItem)

    let previousVersionsItem = NSMenuItem(
      title: String(localized: "Previous Versions"),
      action: #selector(openPreviousVersions(_:)),
      keyEquivalent: ""
    )
    previousVersionsItem.target = self
    previousVersionsItem.image = NSImage(systemSymbolName: "arrow.down.circle", accessibilityDescription: nil)
    helpMenu.addItem(previousVersionsItem)

    let feedbackItem = NSMenuItem(
      title: String(localized: "Send Feedback"),
      action: #selector(sendFeedback(_:)),
      keyEquivalent: ""
    )
    feedbackItem.target = self
    feedbackItem.image = NSImage(systemSymbolName: "bubble.left.and.text.bubble.right", accessibilityDescription: nil)
    helpMenu.addItem(feedbackItem)

    helpMenu.addItem(NSMenuItem.separator())

    let websiteItem = NSMenuItem(
      title: String(localized: "Website"),
      action: #selector(openWebsite(_:)),
      keyEquivalent: ""
    )
    websiteItem.target = self
    websiteItem.image = NSImage(systemSymbolName: "safari", accessibilityDescription: nil)
    helpMenu.addItem(websiteItem)

    let githubItem = NSMenuItem(
      title: String(localized: "GitHub"),
      action: #selector(openGitHub(_:)),
      keyEquivalent: ""
    )
    githubItem.target = self
    githubItem.image = NSImage(systemSymbolName: "chevron.left.forwardslash.chevron.right", accessibilityDescription: nil)
    helpMenu.addItem(githubItem)

    let xItem = NSMenuItem(
      title: String(localized: "Updates on X"),
      action: #selector(openX(_:)),
      keyEquivalent: ""
    )
    xItem.target = self
    xItem.image = NSImage(systemSymbolName: "link", accessibilityDescription: nil)
    helpMenu.addItem(xItem)

    helpMenu.addItem(NSMenuItem.separator())

    let statusPageItem = NSMenuItem(
      title: String(localized: "Status Page"),
      action: #selector(openStatusPage(_:)),
      keyEquivalent: ""
    )
    statusPageItem.target = self
    statusPageItem.image = NSImage(systemSymbolName: "antenna.radiowaves.left.and.right", accessibilityDescription: nil)
    helpMenu.addItem(statusPageItem)

    let callDiagnosticsItem = NSMenuItem(
      title: String(localized: "Call Diagnostics"),
      action: #selector(openCallDiagnostics(_:)),
      keyEquivalent: ""
    )
    callDiagnosticsItem.target = self
    callDiagnosticsItem.image = NSImage(systemSymbolName: "waveform.path.ecg", accessibilityDescription: nil)
    helpMenu.addItem(callDiagnosticsItem)

    helpMenu.addItem(NSMenuItem.separator())

    let clearCacheItem = NSMenuItem(
      title: String(localized: "Reset Local Data…"),
      action: #selector(clearCache(_:)),
      keyEquivalent: ""
    )
    clearCacheItem.target = self
    clearCacheItem.image = NSImage(systemSymbolName: "wrench.and.screwdriver", accessibilityDescription: nil)
    helpMenu.addItem(clearCacheItem)
  }

  @objc private func showPreferences(_ sender: Any?) {
    guard let dependencies else { return }
    dependencies.appBridge.openSettings(dependencies: dependencies, sender: sender)
  }

  @MainActor @objc private func newWindow(_ sender: Any?) {
    (NSApp.delegate as? AppDelegate)?.openNewMainWindow(sender)
  }

  @objc private func openFiles(_ sender: Any?) {
    guard let dependencies else { return }
    FilesWindowController.show(dependencies: dependencies)
  }

  @MainActor @objc private func newThread(_ sender: Any?) {
    MainWindowOpenCoordinator.shared.createNewThread()
  }

  @MainActor @objc private func newTab(_ sender: Any?) {
    MainWindowOpenCoordinator.shared.openTab()
  }

  @objc private func logOut(_ sender: Any?) {
    guard !isPresentingLogoutConfirmation, let window = activeWindow() else { return }
    isPresentingLogoutConfirmation = true

    let alert = NSAlert()
    alert.messageText = String(localized: "Log Out")
    alert.informativeText = String(localized: "Are you sure you want to log out?")
    alert.addButton(withTitle: String(localized: "Cancel"))
    alert.alertStyle = .warning
    let button = alert.addButton(withTitle: String(localized: "Log Out"))
    button.hasDestructiveAction = true

    alert.beginSheetModal(for: window) { [weak self] response in
      Task { @MainActor [weak self] in
        guard let self else { return }
        self.isPresentingLogoutConfirmation = false
        guard response == .alertSecondButtonReturn else { return }
        await self.dependencies?.logOut()
      }
    }
  }

  @objc private func clearCache(_ sender: Any?) {
    AppRecoveryActions.clearCache(confirming: true)
  }

  @objc private func openDocs(_ sender: Any?) {
    openURL("https://inline.chat/docs")
  }

  @objc private func openWhatsNew(_ sender: Any?) {
    guard let announcement = WhatsNewStore.shared.announcement, let parent = activeWindow() else {
      openURL(WhatsNewAnnouncement.changelogURL.absoluteString)
      return
    }
    // Another sheet (possibly this one, opened from the sidebar) already owns the window.
    guard parent.attachedSheet == nil else { return }

    let sheet = NSWindow(contentRect: .zero, styleMask: [.titled], backing: .buffered, defer: false)
    sheet.isReleasedWhenClosed = false
    let hostingController = NSHostingController(
      rootView: WhatsNewView(announcement: announcement, onContinue: { [weak parent, weak sheet] in
        guard let sheet else { return }
        parent?.endSheet(sheet)
      })
    )
    hostingController.sizingOptions = [.preferredContentSize]
    sheet.contentViewController = hostingController
    sheet.setContentSize(hostingController.view.fittingSize)
    parent.beginSheet(sheet)
  }

  @objc private func openPreviousVersions(_ sender: Any?) {
    openURL("https://inline.chat/docs/downloads/previous")
  }

  @objc private func sendFeedback(_ sender: Any?) {
    openURL("https://inline.chat/feedback")
  }

  @objc private func openWebsite(_ sender: Any?) {
    openURL("https://inline.chat")
  }

  @objc private func openGitHub(_ sender: Any?) {
    openURL("https://github.com/inline-chat")
  }

  @objc private func openX(_ sender: Any?) {
    openURL("https://x.com/InlineChat")
  }

  @objc private func openStatusPage(_ sender: Any?) {
    openURL("https://status.inline.chat/")
  }

  private func openURL(_ string: String) {
    guard let url = URL(string: string) else { return }
    NSWorkspace.shared.open(url)
  }

  @objc private func toggleAlwaysOnTop(_ sender: NSMenuItem) {
    guard let window = NSApp.keyWindow else { return }

    window.level = window.level == .floating ? .normal : .floating
    sender.state = window.level == .floating ? .on : .off
  }

  @objc private func openCallDiagnostics(_ sender: Any?) {
    GridCallDiagnosticsWindowController.show(sender: sender)
  }

  @objc private func openMacDevtools(_ sender: Any?) {
    MacDevtoolsWindowController.show(sender: sender)
  }

  @objc private func toggleDevBar(_: Any?) {
    DevBarPreference.toggle()
  }

#if DEBUG || DEBUG_BUILD
  @objc private func openDeveloperPlayground(_ sender: Any?) {
    DeveloperPlaygroundWindowController.show(sender: sender)
  }

#endif

  @objc private func showAllTabs(_ sender: Any?) {
    guard let window = tabOverviewWindow() else { return }
    window.toggleTabOverview(sender)
  }

  private func activeWindow() -> NSWindow? {
    NSApp.keyWindow ?? NSApp.mainWindow
  }

  @objc private func performUndo(_ sender: Any?) {
    performUndoTransition(.undo, sender: sender)
  }

  @objc private func performRedo(_ sender: Any?) {
    performUndoTransition(.redo, sender: sender)
  }

  private func performUndoTransition(_ direction: UndoDirection, sender: Any?) {
    guard let window = activeWindow() else { return }
    if window.firstResponder is any NSTextInputClient {
      // Never fall through to semantic history from an editor. Even if native
      // undo has no target or fails, the application action stays untouched.
      _ = NSApp.sendAction(direction.nativeSelector, to: nil, from: sender)
      return
    }

    guard let dependencies else { return }
    Task {
      switch direction {
      case .undo:
        await dependencies.appUndo.undo(using: dependencies)
      case .redo:
        await dependencies.appUndo.redo(using: dependencies)
      }
    }
  }

  private enum UndoDirection {
    case undo
    case redo

    var nativeSelector: Selector {
      switch self {
      case .undo: Selector(("undo:"))
      case .redo: Selector(("redo:"))
      }
    }
  }

  private func tabOverviewWindow() -> NSWindow? {
    let candidates = [activeWindow()] + NSApp.windows
    return candidates.compactMap { $0 }.first { ($0.tabGroup?.windows.count ?? 0) > 1 }
      ?? activeWindow()
  }

  @objc private func toggleSidebar(_ sender: NSMenuItem) {
    if MainWindowOpenCoordinator.shared.toggleSidebar() == false {
      NotificationCenter.default.post(name: .toggleSidebar, object: nil)
    }
  }

  @objc private func toggleNativeTabBar(_ sender: NSMenuItem) {
    guard let window = activeWindow() else { return }
    window.toggleTabBar(sender)
    sender.state = window.tabGroup?.isTabBarVisible == true ? .on : .off
  }

  @objc private func toggleQuickSearch(_ sender: NSMenuItem) {
    MainWindowOpenCoordinator.shared.toggleCommandBar()
  }

  // MARK: - Navigation Actions

  @objc private func goBack(_ sender: Any?) {
    let coordinator = MainWindowOpenCoordinator.shared
    if coordinator.hasActiveWindow {
      coordinator.goBack()
      return
    }

    if let nav2 = dependencies?.nav2 {
      nav2.goBack()
      return
    }

    dependencies?.nav.goBack()
  }

  @objc private func goForward(_ sender: Any?) {
    let coordinator = MainWindowOpenCoordinator.shared
    if coordinator.hasActiveWindow {
      coordinator.goForward()
      return
    }

    if let nav2 = dependencies?.nav2 {
      nav2.goForward()
      return
    }

    dependencies?.nav.goForward()
  }

  // MARK: - Chat Navigation Actions

  @objc private func prevChat(_ sender: Any?) {
    if MainWindowOpenCoordinator.shared.navigateChat(offset: -1) == false {
      NotificationCenter.default.post(name: .prevChat, object: nil)
    }
  }

  @objc private func nextChat(_ sender: Any?) {
    if MainWindowOpenCoordinator.shared.navigateChat(offset: 1) == false {
      NotificationCenter.default.post(name: .nextChat, object: nil)
    }
  }

  @objc private func prevUnreadChat(_ sender: Any?) {
    MainWindowOpenCoordinator.shared.navigateChat(offset: -1, unreadOnly: true)
  }

  @objc private func nextUnreadChat(_ sender: Any?) {
    MainWindowOpenCoordinator.shared.navigateChat(offset: 1, unreadOnly: true)
  }

  @objc private func performChatCommand(_ sender: NSMenuItem) {
    guard let command = ChatMenuCommand(rawValue: sender.tag) else { return }
    MainWindowOpenCoordinator.shared.performChatMenuCommand(command)
  }

  @objc private func selectHomeSpace(_ sender: Any?) {
    MainWindowOpenCoordinator.shared.activeSpaceMenuContext?.selectHome()
  }

  @objc private func selectSpace(_ sender: NSMenuItem) {
    guard let id = (sender.representedObject as? NSNumber)?.int64Value else { return }
    MainWindowOpenCoordinator.shared.activeSpaceMenuContext?.selectSpace(id)
  }

  @objc private func createSpace(_ sender: Any?) {
    MainWindowOpenCoordinator.shared.activeSpaceMenuContext?.createSpace()
  }

  @objc private func showSpaceSettings(_ sender: Any?) {
    guard let context = MainWindowOpenCoordinator.shared.activeSpaceMenuContext,
          let id = context.selectedSpaceID
    else { return }
    context.showSettings(id)
  }

  @objc private func showSpaceMembers(_ sender: Any?) {
    guard let context = MainWindowOpenCoordinator.shared.activeSpaceMenuContext,
          let id = context.selectedSpaceID
    else { return }
    context.showMembers(id)
  }

  @objc private func inviteToSpace(_ sender: Any?) {
    guard let context = MainWindowOpenCoordinator.shared.activeSpaceMenuContext else { return }
    context.invitePeople(context.selectedSpaceID)
  }

  @objc private func showSpaceIntegrations(_ sender: Any?) {
    guard let context = MainWindowOpenCoordinator.shared.activeSpaceMenuContext,
          let id = context.selectedSpaceID
    else { return }
    context.showIntegrations(id)
  }

  @objc private func showSpaceGrid(_ sender: Any?) {
    guard let context = MainWindowOpenCoordinator.shared.activeSpaceMenuContext,
          let id = (sender as? NSMenuItem)?.representedObject as? NSNumber
    else { return }
    context.showGrid(id.int64Value)
  }

  @objc private func selectAppearance(_ sender: NSMenuItem) {
    guard AppAppearance.pickerOrder.indices.contains(sender.tag) else { return }
    AppSettings.shared.appearance = AppAppearance.pickerOrder[sender.tag]
  }

  @objc private func selectTheme(_ sender: NSMenuItem) {
    guard AppThemePreset.allCases.indices.contains(sender.tag) else { return }
    AppSettings.shared.appTheme = AppThemePreset.allCases[sender.tag]
  }

  @objc private func selectMessageStyle(_ sender: NSMenuItem) {
    guard MessageRenderStyle.allCases.indices.contains(sender.tag) else { return }
    AppSettings.shared.messageRenderStyle = MessageRenderStyle.allCases[sender.tag]
  }

  @objc private func toggleCompactToolbar(_ sender: Any?) {
    AppSettings.shared.usesCompactToolbar.toggle()
  }

  @objc private func toggleSidebarTint(_ sender: Any?) {
    AppSettings.shared.sidebarGlassAndTintEnabled.toggle()
  }

  @objc private func selectSidebarMode(_ sender: NSMenuItem) {
    guard SidebarMode.allCases.indices.contains(sender.tag) else { return }
    AppSettings.shared.sidebarMode = SidebarMode.allCases[sender.tag]
  }

  @objc private func toggleGridInSidebar(_ sender: Any?) {
    AppSettings.shared.showGridInSidebar.toggle()
  }

  @objc private func selectSidebarItemSize(_ sender: NSMenuItem) {
    guard SidebarItemSize.allCases.indices.contains(sender.tag) else { return }
    AppSettings.shared.sidebarItemSize = SidebarItemSize.allCases[sender.tag]
  }

  @objc private func selectSidebarSort(_ sender: NSMenuItem) {
    guard SidebarSortMode.allCases.indices.contains(sender.tag) else { return }
    let mode = SidebarSortMode.allCases[sender.tag]
    guard AppSettings.shared.sidebarMode != .allChats || mode == .recentActivity else { return }
    AppSettings.shared.sidebarSort = mode
  }

  @objc private func selectSidebarCleanupInterval(_ sender: NSMenuItem) {
    guard SidebarCleanupInterval.allCases.indices.contains(sender.tag) else { return }
    AppSettings.shared.sidebarCleanupInterval = SidebarCleanupInterval.allCases[sender.tag]
  }

  @objc private func toggleReplyThreadSidePane(_ sender: Any?) {
    AppSettings.shared.openReplyThreadsInSidePane.toggle()
  }

  @objc private func toggleDockBadge(_ sender: Any?) {
    AppSettings.shared.showDockBadgeUnreadDMs.toggle()
  }

#if SPARKLE
  @MainActor @objc private func handleUpdateMenuAction(_ sender: Any?) {
    guard let dependencies else { return }
    dependencies.updates.performPrimaryAction()
  }

  @MainActor private func bindUpdateMenuItemState() {
    guard let dependencies else { return }
    withObservationTracking {
      applyUpdateMenuItemState(
        dependencies.updates.phase,
        enabled: dependencies.updates.allowsPrimaryAction
      )
    } onChange: { [weak self] in
      Task { @MainActor [weak self] in
        self?.bindUpdateMenuItemState()
      }
    }
  }

  private func applyUpdateMenuItemState(_ phase: SoftwareUpdatePhase, enabled: Bool) {
    updateMenuItem?.title = phase.menuTitle
    updateMenuItemEnabled = enabled
#if DEBUG
    assertUpdateMenuItemBinding(phase)
#endif
  }

#if DEBUG
  private func assertUpdateMenuItemBinding(_ phase: SoftwareUpdatePhase) {
    if let updateMenuItem {
      assert(
        updateMenuItem.title == phase.menuTitle,
        "Update menu title must mirror SoftwareUpdatePhase.menuTitle"
      )
    }
    if let previousPhase = lastAppliedUpdatePhase {
      let titleTransitioned = previousPhase.menuTitle != phase.menuTitle
      if titleTransitioned, let updateMenuItem {
        assert(
          updateMenuItem.title == phase.menuTitle,
          "Update menu title must refresh when status title changes"
        )
      }
    }
    lastAppliedUpdatePhase = phase
  }
#endif
#endif

  @MainActor @objc private func handleCLIInstallerMenuAction(_ sender: Any?) {
    installCLI(sender: sender)
  }

  @MainActor func installCLI(sender: Any? = nil) {
    guard let dependencies else { return }
    CLIInstallerWindowController.show(using: dependencies, sender: sender)
  }

  @MainActor @objc private func handleAgentSetupMenuAction(_ sender: Any?) {
    guard let dependencies else { return }
    AgentSetupWindowController.show(using: dependencies, sender: sender)
  }

  @MainActor private func bindCLIInstallerMenuItemState() {
    guard let dependencies else { return }
    withObservationTracking {
      let phase = dependencies.cliInstaller.phase
      cliInstallerMenuItem?.title = phase.menuTitle
      cliInstallerMenuItemEnabled = phase.allowsPrimaryAction
    } onChange: { [weak self] in
      Task { @MainActor [weak self] in
        self?.bindCLIInstallerMenuItemState()
      }
    }
  }

}

extension AppMenu: NSMenuDelegate {
  func menuNeedsUpdate(_ menu: NSMenu) {
    if menu === filesMenuItem?.menu {
      filesMenuItem?.isHidden = !ExperimentalFeatureFlags.fileBrowserEnabled
    }
    guard menu === spaceMenu else { return }
    menu.removeAllItems()

    guard let context = MainWindowOpenCoordinator.shared.activeSpaceMenuContext else {
      let unavailable = NSMenuItem(title: String(localized: "No Active Space"), action: nil, keyEquivalent: "")
      unavailable.isEnabled = false
      menu.addItem(unavailable)
      return
    }

    let selectedSpace = context.selectedSpaceID.flatMap { selectedID in
      context.spaces.first { $0.id == selectedID }
    }
    let contextTitle = context.selectedSpaceID == nil ? "Home" : selectedSpace?.name ?? "Space"
    menu.addItem(.sectionHeader(title: contextTitle))

    let newThread = NSMenuItem(title: String(localized: "New Thread"), action: #selector(newThread(_:)), keyEquivalent: "")
    newThread.target = self
    menu.addItem(newThread)

    if context.selectedSpaceID != nil {
      let settings = NSMenuItem(title: String(localized: "Space Settings…"), action: #selector(showSpaceSettings(_:)), keyEquivalent: "")
      settings.target = self
      menu.addItem(settings)

      let members = NSMenuItem(title: String(localized: "Members"), action: #selector(showSpaceMembers(_:)), keyEquivalent: "")
      members.target = self
      menu.addItem(members)

      let integrations = NSMenuItem(title: String(localized: "Integrations"), action: #selector(showSpaceIntegrations(_:)), keyEquivalent: "")
      integrations.target = self
      menu.addItem(integrations)
    }

    let gridSpaceID = context.selectedSpaceID
      ?? dependencies?.grid.orderedHomeSpaces.first?.spaceID
    if let gridSpaceID {
      let grid = NSMenuItem(title: String(localized: "Grid"), action: #selector(showSpaceGrid(_:)), keyEquivalent: "")
      grid.target = self
      grid.representedObject = NSNumber(value: gridSpaceID)
      menu.addItem(grid)
    }

    let invite = NSMenuItem(title: String(localized: "Invite…"), action: #selector(inviteToSpace(_:)), keyEquivalent: "")
    invite.target = self
    menu.addItem(invite)

    menu.addItem(NSMenuItem.separator())

    let switchSpaceMenu = NSMenu(title: String(localized: "Switch Space"))
    let home = NSMenuItem(title: String(localized: "Home"), action: #selector(selectHomeSpace(_:)), keyEquivalent: "")
    home.target = self
    home.subtitle = String(localized: "Your main chat list")
    home.state = context.selectedSpaceID == nil ? .on : .off
    switchSpaceMenu.addItem(home)

    if context.spaces.isEmpty == false {
      switchSpaceMenu.addItem(NSMenuItem.separator())
    }

    for space in context.spaces {
      let item = NSMenuItem(title: space.name, action: #selector(selectSpace(_:)), keyEquivalent: "")
      item.target = self
      item.representedObject = NSNumber(value: space.id)
      item.identifier = NSUserInterfaceItemIdentifier("space.select.\(space.id)")
      item.state = context.selectedSpaceID == space.id ? .on : .off
      switchSpaceMenu.addItem(item)
    }

    let switchSpace = NSMenuItem(title: String(localized: "Switch Space"), action: nil, keyEquivalent: "")
    switchSpace.submenu = switchSpaceMenu
    menu.addItem(switchSpace)

    let create = NSMenuItem(title: String(localized: "Create Space…"), action: #selector(createSpace(_:)), keyEquivalent: "")
    create.target = self
    menu.addItem(create)
  }
}

extension AppMenu: NSMenuItemValidation {
  func validateMenuItem(_ menuItem: NSMenuItem) -> Bool {
    // The checkmark follows the front window, not the last window toggled.
    if menuItem.action == #selector(toggleAlwaysOnTop(_:)) {
      menuItem.state = NSApp.keyWindow?.level == .floating ? .on : .off
      return NSApp.keyWindow != nil
    }

    if menuItem.action == #selector(toggleDevBar(_:)) {
      menuItem.state = DevBarPreference.isVisible ? .on : .off
      return true
    }

    guard let dependencies else { return false }

    if menuItem === filesMenuItem {
      return ExperimentalFeatureFlags.fileBrowserEnabled && dependencies.auth.getCurrentUserId() != nil
    }

#if SPARKLE
    if menuItem == updateMenuItem {
      return updateMenuItemEnabled
    }
#endif

    if menuItem == cliInstallerMenuItem {
      return cliInstallerMenuItemEnabled
    }

    if menuItem === closeWindowMenuItem {
      guard let window = activeWindow() else { return false }
      menuItem.title = (window.tabGroup?.windows.count ?? 0) > 1 ? "Close Tab" : "Close Window"
      return true
    }

    if menuItem === undoMenuItem {
      return validateUndoMenuItem(menuItem, direction: .undo, dependencies: dependencies)
    }
    if menuItem === redoMenuItem {
      return validateUndoMenuItem(menuItem, direction: .redo, dependencies: dependencies)
    }

    if let command = ChatMenuCommand(rawValue: menuItem.tag), chatMenuItems[command] === menuItem {
      guard let context = MainWindowOpenCoordinator.shared.activeChatMenuContext else {
        menuItem.title = ChatMenuContext.placeholderTitle(for: command)
        menuItem.state = .off
        return false
      }
      menuItem.title = context.title(for: command)
      switch command {
      case .toggleFollow:
        menuItem.state = context.isFollowing ? .on : .off
      case .togglePin:
        menuItem.state = context.isPinned ? .on : .off
      case .toggleArchive:
        menuItem.state = context.isArchived ? .on : .off
      default:
        menuItem.state = .off
      }
      if command == .rename {
        return context.isEnabled(command) && MainWindowOpenCoordinator.shared.canRenameThread
      }
      return context.isEnabled(command)
    }

    let settings = AppSettings.shared
    if menuItem.action == #selector(selectAppearance(_:)) {
      guard AppAppearance.pickerOrder.indices.contains(menuItem.tag) else { return false }
      menuItem.state = settings.appearance == AppAppearance.pickerOrder[menuItem.tag] ? .on : .off
      return true
    }
    if menuItem.action == #selector(selectTheme(_:)) {
      guard AppThemePreset.allCases.indices.contains(menuItem.tag) else { return false }
      menuItem.state = settings.appTheme == AppThemePreset.allCases[menuItem.tag] ? .on : .off
      return true
    }
    if menuItem.action == #selector(makeTextBigger(_:)) {
      return settings.canIncreaseChatTextSize
    }
    if menuItem.action == #selector(makeTextSmaller(_:)) {
      return settings.canDecreaseChatTextSize
    }
    if menuItem.action == #selector(makeTextNormalSize(_:)) {
      return !settings.isChatTextSizeDefault
    }
    if menuItem.action == #selector(selectMessageStyle(_:)) {
      guard MessageRenderStyle.allCases.indices.contains(menuItem.tag) else { return false }
      menuItem.state = settings.messageRenderStyle == MessageRenderStyle.allCases[menuItem.tag] ? .on : .off
      return true
    }
    if menuItem.action == #selector(toggleCompactToolbar(_:)) {
      menuItem.state = settings.usesCompactToolbar ? .on : .off
      return true
    }
    if menuItem.action == #selector(toggleSidebarTint(_:)) {
      menuItem.state = settings.sidebarGlassAndTintEnabled ? .on : .off
      return true
    }
    if menuItem.action == #selector(selectSidebarMode(_:)) {
      guard SidebarMode.allCases.indices.contains(menuItem.tag) else { return false }
      menuItem.state = settings.sidebarMode == SidebarMode.allCases[menuItem.tag] ? .on : .off
      return true
    }
    if menuItem.action == #selector(toggleGridInSidebar(_:)) {
      menuItem.title = settings.showGridInSidebar
        ? "Hide Grid in Sidebar"
        : "Show Grid in Sidebar"
      menuItem.state = .off
      return true
    }
    if menuItem.action == #selector(selectSidebarItemSize(_:)) {
      guard SidebarItemSize.allCases.indices.contains(menuItem.tag) else { return false }
      menuItem.state = settings.sidebarItemSize == SidebarItemSize.allCases[menuItem.tag] ? .on : .off
      return true
    }
    if menuItem.action == #selector(selectSidebarSort(_:)) {
      guard SidebarSortMode.allCases.indices.contains(menuItem.tag) else { return false }
      let mode = SidebarSortMode.allCases[menuItem.tag]
      let effectiveMode: SidebarSortMode = settings.sidebarMode == .allChats ? .recentActivity : settings.sidebarSort
      menuItem.state = effectiveMode == mode ? .on : .off
      return settings.sidebarMode != .allChats || mode == .recentActivity
    }
    if menuItem.action == #selector(selectSidebarCleanupInterval(_:)) {
      guard SidebarCleanupInterval.allCases.indices.contains(menuItem.tag) else { return false }
      menuItem.state = settings.sidebarCleanupInterval == SidebarCleanupInterval.allCases[menuItem.tag] ? .on : .off
      return true
    }
    if menuItem.action == #selector(toggleReplyThreadSidePane(_:)) {
      menuItem.state = settings.openReplyThreadsInSidePane ? .on : .off
      return true
    }
    if menuItem.action == #selector(toggleDockBadge(_:)) {
      menuItem.state = settings.showDockBadgeUnreadDMs ? .on : .off
      return true
    }

    if menuItem.action == #selector(prevUnreadChat(_:)) || menuItem.action == #selector(nextUnreadChat(_:)) {
      return MainWindowOpenCoordinator.shared.canNavigateChat
    }

    if menuItem.action == #selector(prevChat(_:)) || menuItem.action == #selector(nextChat(_:)) {
      if MainWindowOpenCoordinator.shared.canNavigateChat {
        return true
      }
      if dependencies.nav2 != nil {
        return true
      }
      let nav = dependencies.nav
      return nav.selectedTab == .inbox || nav.selectedTab == .archive
    }

    if menuItem.action == #selector(newThread(_:)) {
      return dependencies.auth.currentUserId != nil && dependencies.viewModel.topLevelRoute == .main
    }

    if menuItem.action == #selector(goBack(_:)) {
      let coordinator = MainWindowOpenCoordinator.shared
      if coordinator.hasActiveWindow {
        return coordinator.canGoBack
      }
      if let nav2 = dependencies.nav2 {
        return nav2.canGoBack
      }
      return dependencies.nav.canGoBack
    }

    if menuItem.action == #selector(goForward(_:)) {
      let coordinator = MainWindowOpenCoordinator.shared
      if coordinator.hasActiveWindow {
        return coordinator.canGoForward
      }
      if let nav2 = dependencies.nav2 {
        return nav2.canGoForward
      }
      return dependencies.nav.canGoForward
    }

    if menuItem.action == #selector(toggleNativeTabBar(_:)) || menuItem == tabBarMenuItem {
      guard let window = activeWindow() else { return false }
      menuItem.state = window.tabGroup?.isTabBarVisible == true ? .on : .off
      return true
    }

    if menuItem.action == #selector(showAllTabs(_:)) {
      guard let window = tabOverviewWindow() else { return false }
      return (window.tabGroup?.windows.count ?? 0) > 1
    }

    return true
  }

  private func validateUndoMenuItem(
    _ menuItem: NSMenuItem,
    direction: UndoDirection,
    dependencies: AppDependencies
  ) -> Bool {
    if let window = activeWindow(), window.firstResponder is any NSTextInputClient {
      let undoManager = window.firstResponder?.undoManager ?? window.undoManager
      switch direction {
      case .undo:
        menuItem.title = undoManager?.undoMenuItemTitle ?? String(localized: "Undo")
        return undoManager?.canUndo == true
      case .redo:
        menuItem.title = undoManager?.redoMenuItemTitle ?? String(localized: "Redo")
        return undoManager?.canRedo == true
      }
    }

    switch direction {
    case .undo:
      menuItem.title = dependencies.appUndo.undoMenuTitle
      return dependencies.appUndo.canUndo
    case .redo:
      menuItem.title = dependencies.appUndo.redoMenuTitle
      return dependencies.appUndo.canRedo
    }
  }
}
