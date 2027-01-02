import AppKit
import InlineKit
import InlineMacUI

/// Opens `inline.chat` chat, public space, and invite links in this app.
/// macOS only hands universal links to apps from Safari, so without this a
/// chat link clicked inside Inline lands in a non-Safari default browser.
enum InlineWebLinkOpener {
  /// Opens `url` in Inline when it is an Inline web link, otherwise with the default app.
  @MainActor @discardableResult
  static func open(_ url: URL) -> Bool {
    if openInApp(url) || openStickerImport(url) { return true }
    return NSWorkspace.shared.open(url)
  }

  /// Schemes a link in a message opens without asking: the web and mail. Anything else hands the
  /// link to whichever app claims the scheme (file shares, terminals, other apps' actions).
  static let schemesOpenedWithoutAsking: Set<String> = ["http", "https", "mailto"]

  /// Opens a link someone put in a message. Web and mail links open as before; any other scheme
  /// asks first, showing the full link and the app it would open in.
  @MainActor
  static func openFromMessage(_ url: URL, message: FullMessage, window: NSWindow?) {
    if openStickerImport(url, from: message, over: window) { return }
    guard let scheme = url.scheme?.lowercased() else { return }
    if schemesOpenedWithoutAsking.contains(scheme) {
      open(url)
      return
    }
    guard let app = NSWorkspace.shared.urlForApplication(toOpen: url) else {
      let alert = NSAlert()
      alert.messageText = String(localized: "No app can open this link")
      alert.informativeText = url.absoluteString
      alert.addButton(withTitle: String(localized: "OK"))
      alert.runModal()
      return
    }
    let appName = FileManager.default.displayName(atPath: app.path)
    let alert = NSAlert()
    alert.alertStyle = .warning
    alert.messageText = String(localized: "Open this link in \(appName)?")
    alert.informativeText = String(localized: "\(url.absoluteString)\n\nThis link isn't a web page. Continue only if you expected it.")
    alert.addButton(withTitle: String(localized: "Open"))
    alert.addButton(withTitle: String(localized: "Cancel"))
    guard alert.runModal() == .alertFirstButtonReturn else { return }
    NSWorkspace.shared.open(url)
  }

  /// Opens the import page for a link to a Telegram sticker pack. Returns false for any other URL.
  /// A sticker picked there goes to the chat of `message`, when it is given.
  @MainActor
  private static func openStickerImport(_ url: URL, from message: FullMessage? = nil, over window: NSWindow? = nil) -> Bool {
    guard StickerLink.opensImport(url) else { return false }
    let page = StickerSheetPage.telegram(link: url.absoluteString)
    if let message {
      StickerSheetPresenter.present(page, from: message, over: window)
    } else {
      StickerSheetPresenter.present(page, over: window ?? NSApp.keyWindow)
    }
    return true
  }

  /// Routes an Inline web link through the app's URL handler. Returns false for any other URL.
  @MainActor
  static func openInApp(_ url: URL) -> Bool {
    guard let deepLink = InlineDeepLink(universalLink: url),
          let appURL = deepLink.url(),
          let appDelegate = NSApp.delegate as? AppDelegate
    else { return false }
    appDelegate.application(NSApp, open: [appURL])
    return true
  }
}
