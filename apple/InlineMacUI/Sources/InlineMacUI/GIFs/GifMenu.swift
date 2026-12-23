import AppKit
import InlineKit
import InlineProtocol
import InlineUI
import RealtimeV2

/// What menus offer for a GIF, in the picker and in messages.
@MainActor
public enum GifMenu {
  /// `notice` hears what became of what was chosen.
  public static func items(for gif: PickableGif, notice: @escaping (GifNotice) -> Void) -> [NSMenuItem] {
    var items = items(for: GifActions.actions(for: gif), notice: notice)
    if case let .inline(gif) = gif, GifStore.shared.config.canEditLibrary { items += publishing(gif, notice) }
    return items
  }

  public static func items(for message: InlineKit.Message, video: InlineKit.Video?, notice: @escaping (GifNotice) -> Void) -> [NSMenuItem] {
    items(for: GifActions.actions(for: message, video: video), notice: notice)
  }

  private static func items(for actions: [GifAction], notice: @escaping (GifNotice) -> Void) -> [NSMenuItem] {
    actions.map { action in
      let item = StickerMenuItem(action.title, symbol: action.symbol) {
        Task { if let result = await action.run() { notice(result) } }
      }
      if !action.choices.isEmpty {
        let submenu = NSMenu()
        for choice in action.choices {
          submenu.addItem(StickerMenuItem(choice.title, symbol: choice.symbol) {
            Task { if let result = await choice.run() { notice(result) } }
          })
        }
        item.submenu = submenu
      }
      return item
    }
  }

  // MARK: The Inline library, for Inline's own team

  private static func publishing(_ gif: Gif, _ notice: @escaping (GifNotice) -> Void) -> [NSMenuItem] {
    let isPublished = gif.hasTitle
    var items: [NSMenuItem] = [.separator(), StickerMenuItem(
      isPublished ? String(localized: "Edit in Inline GIFs…") : String(localized: "Add to Inline GIFs…"),
      symbol: isPublished ? "pencil" : "tray.and.arrow.up"
    ) {
      guard let words = askForWords(gif) else { return }
      Task { await notice(tell(String(localized: "Saved in Inline GIFs")) { try await GifStore.shared.publish(words) }) }
    }]
    if isPublished {
      items.append(StickerMenuItem(String(localized: "Remove from Inline GIFs"), symbol: "tray") {
        Task { await notice(tell(String(localized: "Removed from Inline GIFs")) { try await GifStore.shared.unpublish(gif.id) }) }
      })
    }
    return items
  }

  private static func tell(_ done: String, _ change: () async throws -> Void) async -> GifNotice {
    do {
      try await change()
      return GifNotice(text: done)
    } catch let RealtimeDirectRpcError.rpcError(_, reason?, _) where !reason.isEmpty {
      // Such as for a copy of a GIF on KLIPY, which can't be told apart here.
      return GifNotice(text: reason, isError: true)
    } catch { return GifNotice(text: String(localized: "Couldn’t change Inline GIFs. Please try again."), isError: true) }
  }

  /// The words people find the GIF by. Nil when cancelled.
  private static func askForWords(_ gif: Gif) -> LibraryGif? {
    let title = NSTextField(string: gif.title)
    title.placeholderString = String(localized: "Title, like “Thumbs up”")
    let keywords = NSTextField(string: gif.keywords.joined(separator: ", "))
    keywords.placeholderString = String(localized: "Keywords, separated by commas")
    let fields = NSStackView(views: [title, keywords])
    fields.orientation = .vertical
    fields.spacing = 8
    fields.frame = NSRect(x: 0, y: 0, width: 280, height: 56)
    [title, keywords].forEach { $0.widthAnchor.constraint(equalToConstant: 280).isActive = true }
    title.nextKeyView = keywords

    let alert = NSAlert()
    alert.messageText = gif.hasTitle ? String(localized: "Edit in Inline GIFs") : String(localized: "Add to Inline GIFs")
    alert.informativeText = String(localized: "Everyone on Inline can find this GIF by these words.")
    alert.accessoryView = fields
    alert.addButton(withTitle: gif.hasTitle ? String(localized: "Save") : String(localized: "Add"))
    alert.addButton(withTitle: String(localized: "Cancel"))
    alert.window.initialFirstResponder = title
    guard alert.runModal() == .alertFirstButtonReturn else { return nil }
    let name = title.stringValue.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !name.isEmpty else {
      NSSound.beep()
      return nil
    }
    return .with {
      $0.gifID = gif.id
      $0.title = name
      $0.keywords = keywords.stringValue.split(separator: ",")
        .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty }
    }
  }
}
