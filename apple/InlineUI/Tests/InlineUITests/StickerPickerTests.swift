import InlineKit
import InlineProtocol
import StickerMedia
import Testing

@testable import InlineStickers

@Suite("Sticker picker")
struct StickerPickerTests {
  private static func sticker(_ id: Int64, pack: Int64, _ emoji: String, keywords: [String] = []) -> InlineProtocol.Sticker {
    .with {
      $0.id = id
      $0.packID = pack
      $0.emojis = [emoji]
      $0.keywords = keywords
    }
  }

  private var shelf: StickerShelf {
    var shelf = StickerShelf()
    shelf.packs = [.with { $0.id = 1; $0.title = "Cats" }, .with { $0.id = 2; $0.title = "Dogs" }, .with { $0.id = 3; $0.title = "Still loading" }]
    shelf.stickers = [
      1: [Self.sticker(10, pack: 1, "👍"), Self.sticker(11, pack: 1, "😂", keywords: ["laughing"])],
      2: [Self.sticker(20, pack: 2, "👍🏽")],
    ]
    shelf.recents = [Self.sticker(20, pack: 2, "👍🏽")]
    return shelf
  }

  @Test func sectionsLeaveOutWhatIsEmpty() {
    let sections = shelf.sections
    #expect(sections.map(\.kind) == [.recents, .pack(1), .pack(2)])
    #expect(sections[1].cover?.id == 10)
    #expect(sections[1].packID == 1)
    #expect(shelf.results(for: "  ") == sections)
  }

  @Test func searchFindsKeywordsTitlesAndEmoji() {
    func found(_ query: String) -> [Int64] { shelf.results(for: query).flatMap(\.stickers).map(\.id) }
    #expect(found("laugh").contains(11))
    #expect(found("dogs") == [20])
    // Whatever the skin tone, and each sticker once.
    #expect(found("👍") == [20, 10])
    #expect(found("zzzz").isEmpty)
    #expect(shelf.results(for: "zzzz").isEmpty)
  }

  @Test func onlyALoneEmojiIsOfferedStickers() {
    #expect(shelf.suggestions(forDraft: "👍").map(\.id) == [20, 10])
    #expect(shelf.suggestions(forDraft: " 👍 ").map(\.id) == [20, 10])
    #expect(shelf.suggestions(forDraft: "👍👍").isEmpty)
    #expect(shelf.suggestions(forDraft: "ok 👍").isEmpty)
    #expect(shelf.suggestions(forDraft: "1").isEmpty)
    #expect(shelf.suggestions(forDraft: "").isEmpty)
  }

  @Test func aKindThisVersionDoesNotKnowShowsItsStill() {
    #expect(StickerAsset(.with { $0.id = 1; $0.format = .lottie })?.format == .lottie)
    #expect(StickerAsset(.with { $0.id = 1; $0.format = .UNRECOGNIZED(99) })?.format == .still)
    // The cover of a pack without stickers.
    #expect(StickerAsset(InlineProtocol.Sticker()) == nil)
  }

  @Test func stickersKeepTheirShapeAndAreNotEnlarged() {
    let wide = InlineProtocol.Sticker.with { $0.w = 512; $0.h = 256 }
    #expect(wide.fitted(in: 180) == .init(width: 180, height: 90))
    let small = InlineProtocol.Sticker.with { $0.w = 100; $0.h = 100 }
    #expect(small.fitted(in: 180) == .init(width: 100, height: 100))
  }
}
