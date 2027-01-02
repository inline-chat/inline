import Foundation
import InlineKit
import InlineProtocol
import TextProcessing

/// One run of stickers in the picker.
public struct StickerPickerSection: Equatable, Sendable {
  public enum Kind: Hashable, Sendable { case favorites, recents, pack(Int64), results }

  public let kind: Kind
  public let title: String
  public let stickers: [InlineProtocol.Sticker]
  /// The pack's cover, shown on its button.
  public let cover: InlineProtocol.Sticker?

  public var packID: Int64? { if case let .pack(id) = kind { id } else { nil } }
}

public extension StickerShelf {
  /// What the picker shows: favorites, what was used last, then each pack.
  var sections: [StickerPickerSection] {
    var sections = [
      StickerPickerSection(kind: .favorites, title: String(localized: "Favorites"), stickers: favorites, cover: nil),
      StickerPickerSection(kind: .recents, title: String(localized: "Recently Used"), stickers: recents, cover: nil),
    ]
    for pack in packs {
      let contents = stickers[pack.id] ?? []
      sections.append(StickerPickerSection(
        kind: .pack(pack.id), title: pack.title, stickers: contents, cover: pack.hasCover ? pack.cover : contents.first
      ))
    }
    return sections.filter { !$0.stickers.isEmpty }
  }

  /// Stickers for a word or an emoji. A word also finds the stickers of the emoji it names.
  func results(for query: String) -> [StickerPickerSection] {
    let query = query.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !query.isEmpty else { return sections }
    let found = search(query, emojis: EmojiPickerData.suggestions(matching: query, limit: 12).map(\.emoji))
    return found.isEmpty ? [] : [.init(kind: .results, title: "", stickers: found, cover: nil)]
  }

  /// Offered above the composer while its whole text is one emoji.
  func suggestions(forDraft text: String) -> [InlineProtocol.Sticker] {
    let text = text.trimmingCharacters(in: .whitespacesAndNewlines)
    guard text.count == 1, text.isAllEmojis else { return [] }
    return Array(stickers(for: text).prefix(30))
  }
}
