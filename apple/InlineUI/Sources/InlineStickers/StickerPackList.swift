import InlineKit
import InlineProtocol
import SwiftUI

/// The user's packs, in the order the picker shows them.
struct StickerPackList: View {
  @Binding var path: [StickerSheetPage]
  @ObservedObject private var store = StickerLibraryStore.shared
  @State private var request = StickerRequest()

  var body: some View {
    StickerPageLayout(title: String(localized: "Stickers")) {
      #if os(iOS)
      if store.shelf.packs.count > 1 { EditButton() }
      #endif
    } page: {
      list
    }
    .stickerRequest(request)
    .task { store.refresh() }
  }

  private var list: some View {
    List {
      Section {
        Button("Import from Telegram", systemImage: "paperplane") { path.append(.telegram()) }
        Button("New Pack", systemImage: "plus.square") { path.append(.editor(packID: nil)) }
      }
      #if os(macOS)
      .listRowSeparator(.hidden)
      #endif
      if !store.shelf.packs.isEmpty {
        Section("Your Stickers") {
          ForEach(store.shelf.packs, id: \.id) { pack in
            Button { path.append(.packID(pack.id)) } label: { StickerPackRow(pack: pack) }
              .buttonStyle(.plain)
              .contextMenu {
                Button("Remove", systemImage: "minus.circle") { remove(pack.id) }
              }
          }
          .onMove { from, to in
            var ids = store.shelf.packs.map(\.id)
            ids.move(fromOffsets: from, toOffset: to)
            request.runAlso { try await store.order(ids) }
          }
          .onDelete { offsets in offsets.map { store.shelf.packs[$0].id }.forEach(remove) }
        }
      }
      if !store.shelf.recents.isEmpty {
        Section {
          Button("Clear Recently Used") { request.runAlso { try await store.clearRecents() } }
        }
      }
    }
  }

  private func remove(_ packID: Int64) {
    request.runAlso { try await store.remove(packID: packID) }
  }
}

private struct StickerPackRow: View {
  let pack: InlineProtocol.StickerPack

  var body: some View {
    HStack(spacing: 12) {
      StickerImage(pack.hasCover ? pack.cover : nil, plays: false).frame(width: 36, height: 36)
      VStack(alignment: .leading, spacing: 2) {
        Text(pack.title).lineLimit(1)
        Text(pack.pending > 0 ? "\(pack.count) stickers, \(pack.pending) on the way" : "\(pack.count) stickers")
          .font(.callout)
          .foregroundStyle(.secondary)
      }
      Spacer(minLength: 0)
    }
    .contentShape(.rect)
    .accessibilityElement(children: .combine)
  }
}
