import Foundation

public enum StickerLink {
  /// The page that opens a pack in Inline.
  public static func url(slug: String) -> URL? { URL(string: "https://inline.chat/stickers/\(slug)") }

  static func isSlug(_ text: String) -> Bool {
    (4 ... 80).contains(text.utf8.count) && text.utf8.allSatisfy {
      (48 ... 57).contains($0) || (65 ... 90).contains($0) || (97 ... 122).contains($0) || $0 == 45 || $0 == 95
    }
  }

  /// Whether text is a link to a Telegram sticker pack, so the server is only asked about those.
  public static func isTelegramPack(_ text: String) -> Bool {
    let text = text.trimmingCharacters(in: .whitespacesAndNewlines)
    return text.wholeMatch(
      of: /(?i)(?:(?:https?:\/\/)?(?:www\.)?(?:t\.me|telegram\.me|telegram\.dog)\/addstickers\/|tg:(?:\/\/)?addstickers\/?\?set=)[a-z][a-z0-9_]{0,63}\/?/
    ) != nil
  }
}
