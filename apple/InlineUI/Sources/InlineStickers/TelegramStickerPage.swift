import InlineKit
import SwiftUI

/// Copies a public Telegram pack into Inline.
struct TelegramStickerPage: View {
  private let done: (Int64) -> Void
  private let cancel: () -> Void

  @State private var link: String
  @State private var hasRights = false
  @State private var request = StickerRequest()
  @FocusState private var isFocused: Bool

  init(link: String, done: @escaping (Int64) -> Void, cancel: @escaping () -> Void) {
    _link = State(initialValue: link)
    self.done = done
    self.cancel = cancel
  }

  private var isLink: Bool { StickerLink.isTelegramPack(link) }

  var body: some View {
    StickerPageLayout(
      title: String(localized: "Import from Telegram"),
      action: StickerPageAction(title: "Import", isEnabled: isLink && hasRights, isRunning: request.isRunning, perform: start),
      cancel: cancel
    ) { form }
      .stickerRequest(request)
      .onAppear { isFocused = link.isEmpty }
  }

  private var form: some View {
    Form {
      Section {
        TextField("Link", text: $link, prompt: Text(verbatim: "t.me/addstickers/Name"))
          .focused($isFocused)
          .autocorrectionDisabled()
          #if os(iOS)
          .textInputAutocapitalization(.never)
          .keyboardType(.URL)
          #endif
          .onSubmit(start)
      } footer: {
        if let page = StickerLink.telegramPage(link) {
          // A tapped link opens this page, so its pack can still be seen first.
          Link("View on Telegram", destination: page)
        } else {
          Text(link.isEmpty
            ? "In Telegram, open the pack and choose Share to copy its link."
            : "This isn’t a link to a Telegram sticker pack.")
            .foregroundStyle(.secondary)
        }
      }
      Section {
        Toggle("I made these stickers, or I’m allowed to use them here", isOn: $hasRights)
      } footer: {
        Text("Anyone who gets one of these stickers can add the pack. Its artist can ask us to take it down.")
          .foregroundStyle(.secondary)
      }
    }
    .formStyle(.grouped)
  }

  private func start() {
    guard isLink, hasRights else { return }
    let link = link.trimmingCharacters(in: .whitespacesAndNewlines)
    request.run {
      let pack = try await StickerLibraryStore.shared.importPack(url: link)
      if request.isShown { done(pack.id) }
    }
  }
}
