import InlineKit
import InlineProtocol
import SwiftUI

/// A pack's stickers, with what can be done with the pack.
struct StickerPackPage: View {
  let pack: GetStickerPackInput.OneOf_Pack
  @Binding var path: [StickerSheetPage]
  let send: ((InlineProtocol.Sticker) -> Void)?
  /// Called once the pack is gone.
  let leave: () -> Void

  @ObservedObject private var store = StickerLibraryStore.shared
  @State private var loaded: GetStickerPackResult?
  @State private var loadError: String?
  @State private var request = StickerRequest()
  @State private var isReporting = false
  @State private var isDeleting = false
  @State private var reason = ""

  private var info: InlineProtocol.StickerPack? {
    store.shelf.packs.first(where: matches) ?? loaded?.pack
  }

  private var stickers: [InlineProtocol.Sticker]? {
    info.flatMap { store.shelf.stickers[$0.id] } ?? loaded?.stickers
  }

  private var packID: Int64? {
    if let info { return info.id }
    if case let .packID(id) = pack { return id }
    return nil
  }

  private var isAdded: Bool { store.shelf.packs.contains(where: matches) }

  /// The Telegram pack this one was copied from.
  private var original: URL? {
    guard let info, info.hasSourceURL, let url = URL(string: info.sourceURL), url.scheme == "https" else { return nil }
    return url
  }

  private func matches(_ info: InlineProtocol.StickerPack) -> Bool {
    switch pack {
    case let .packID(id): info.id == id
    case let .slug(slug): info.slug == slug
    }
  }

  var body: some View {
    StickerPageLayout(title: info?.title ?? "", original: originalOnMac, action: addOnMac) {
      if let info {
        menu(info)
      } else if loadError != nil, packID != nil {
        // Its creator may have deleted it, while messages still show its stickers.
        Menu("More", systemImage: "ellipsis") { reportButton }
      }
    } page: {
      if let info, let stickers {
        contents(info, stickers)
      } else if let loadError {
        StickerLoadFailure(message: loadError) { Task { await load() } }
      } else {
        ProgressView().frame(maxWidth: .infinity, maxHeight: .infinity)
      }
    }
    .stickerRequest(request)
    .alert("Report Stickers", isPresented: $isReporting) {
      TextField("What’s wrong with them?", text: $reason)
      Button("Cancel", role: .cancel) {}
      Button("Report") { report() }
        .disabled(reason.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
    }
    .confirmationDialog("Delete this pack for everyone?", isPresented: $isDeleting, titleVisibility: .visible) {
      Button("Delete", role: .destructive) {
        guard let id = info?.id else { return }
        request.run {
          try await store.delete(packID: id)
          if request.isShown { leave() }
        }
      }
    } message: {
      Text("It leaves everyone’s stickers. Messages keep showing the ones already sent.")
    }
    .task { await load() }
  }

  /// On Mac, the sheet credits the pack beside its title.
  private var originalOnMac: URL? {
    #if os(macOS)
    original
    #else
    nil
    #endif
  }

  /// On Mac, adding the pack is the sheet's button.
  private var addOnMac: StickerPageAction? {
    #if os(macOS)
    guard let info, !isAdded else { return nil }
    return StickerPageAction(title: addTitle(info), isEnabled: info.count > 0, isRunning: request.isRunning) { add(info) }
    #else
    nil
    #endif
  }

  private func addTitle(_ info: InlineProtocol.StickerPack) -> LocalizedStringKey { "Add \(info.count) Stickers" }

  private func add(_ info: InlineProtocol.StickerPack) {
    request.run { try await store.add(info) }
  }

  private func contents(_ info: InlineProtocol.StickerPack, _ stickers: [InlineProtocol.Sticker]) -> some View {
    ScrollView {
      #if os(iOS)
      if let original { StickerPackCredit(original: original) }
      #endif
      LazyVGrid(columns: [GridItem(.adaptive(minimum: 76), spacing: 8)], spacing: 8) {
        ForEach(stickers, id: \.id) { sticker in
          StickerCell(sticker: sticker, isFavorite: store.shelf.isFavorite(sticker.id), send: send)
        }
      }
      .padding(16)
      if info.pending > 0 {
        Label("\(info.pending) more on the way", systemImage: "arrow.down.circle")
          .font(.callout)
          .foregroundStyle(.secondary)
          .padding(.bottom, 16)
      }
      if info.failed > 0 {
        Text("\(info.failed) couldn’t be used")
          .font(.callout)
          .foregroundStyle(.secondary)
          .padding(.bottom, 16)
      }
    }
    #if os(iOS)
    .safeAreaInset(edge: .bottom) {
      if !isAdded {
        Button { add(info) } label: { Text(addTitle(info)).frame(maxWidth: .infinity) }
          .buttonStyle(.borderedProminent)
          .controlSize(.large)
          .disabled(request.isRunning || info.count == 0)
          .padding(16)
          .background(.bar)
      }
    }
    #endif
  }

  private func menu(_ info: InlineProtocol.StickerPack) -> some View {
    Menu("More", systemImage: "ellipsis") {
      if let link = StickerLink.url(slug: info.slug) { ShareLink(item: link) { Label("Share", systemImage: "square.and.arrow.up") } }
      if info.editable {
        // Until all of its stickers are there to be seen.
        Button("Edit", systemImage: "pencil") { path.append(.editor(packID: info.id)) }.disabled(info.pending > 0)
      }
      if let original {
        Link(destination: original) { Label("View on Telegram", systemImage: "arrow.up.forward") }
      }
      Divider()
      if isAdded {
        Button("Remove", systemImage: "minus.circle") { request.run { try await store.remove(packID: info.id) } }
      }
      if info.editable {
        Button("Delete…", systemImage: "trash", role: .destructive) { isDeleting = true }
      } else {
        reportButton
      }
    }
  }

  private var reportButton: some View {
    Button("Report…", systemImage: "exclamationmark.bubble") {
      reason = ""
      isReporting = true
    }
  }

  private func load() async {
    loadError = nil
    do { loaded = try await store.pack(pack) } catch is CancellationError {} catch { loadError = error.localizedDescription }
  }

  private func report() {
    guard let id = packID else { return }
    // The server counts the way UTF-16 does.
    let reason = String(decoding: reason.trimmingCharacters(in: .whitespacesAndNewlines).utf16.prefix(1000), as: UTF16.self)
    request.run { try await store.report(packID: id, reason: reason) }
  }
}

/// A sticker in a pack. Pressing it sends it, where that is possible.
private struct StickerCell: View {
  let sticker: InlineProtocol.Sticker
  let isFavorite: Bool
  let send: ((InlineProtocol.Sticker) -> Void)?

  var body: some View {
    Group {
      if let send { Button { send(sticker) } label: { image }.buttonStyle(.plain) } else { image }
    }
    .accessibilityLabel(sticker.spokenName)
    .contextMenu {
      if let send { Button("Send", systemImage: "arrow.up.circle") { send(sticker) } }
      Button(isFavorite ? "Remove from Favorites" : "Add to Favorites", systemImage: isFavorite ? "star.slash" : "star") {
        Task { try? await StickerLibraryStore.shared.setFavorite(sticker, !isFavorite) }
      }
    }
  }

  private var image: some View {
    StickerImage(sticker).frame(height: 76).frame(maxWidth: .infinity).contentShape(.rect)
  }
}
