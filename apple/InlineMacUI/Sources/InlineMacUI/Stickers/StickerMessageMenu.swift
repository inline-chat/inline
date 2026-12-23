import AppKit
import InlineKit
import InlineProtocol
import InlineStickers

/// What a message's menu offers for its sticker.
@MainActor
public enum StickerMessageMenu {
  public static func items(
    for sticker: InlineProtocol.Sticker, open: @escaping (StickerSheetPage) -> Void
  ) -> [NSMenuItem] {
    guard ExperimentalFeatureFlags.stickersEnabled else { return [] }
    let store = StickerLibraryStore.shared
    let isFavorite = store.shelf.isFavorite(sticker.id)
    var items: [NSMenuItem] = [StickerMenuItem(
      isFavorite ? String(localized: "Remove from Favorite Stickers") : String(localized: "Add to Favorite Stickers"),
      symbol: isFavorite ? "star.slash" : "star"
    ) { Task { try? await store.setFavorite(sticker, !isFavorite) } }]
    if sticker.packID != 0 {
      items.append(StickerMenuItem(String(localized: "View Sticker Pack"), symbol: "square.grid.2x2") {
        open(.packID(sticker.packID))
      })
    }
    return items
  }
}
