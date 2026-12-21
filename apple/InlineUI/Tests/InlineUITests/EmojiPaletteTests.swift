import CoreGraphics
import Testing

@testable import InlineUI

@MainActor
@Suite("Emoji palette")
struct EmojiPaletteTests {
  private func hues(_ emoji: String) -> [Double] { EmojiPalette.read(emoji).map(\.hsb.hue) }

  @Test("a red heart gives red and a lighter red")
  func heart() {
    let tones = EmojiPalette.read("❤️")
    #expect(tones.count == 2)
    for hue in hues("❤️") { #expect(hue < 20 || hue > 340) }
    #expect(tones[1] == tones[0].tint)
  }

  @Test("an emoji of several colors gives its main ones")
  func severalColors() {
    let joy = hues("😂")
    #expect(joy.contains { (25 ... 60).contains($0) })
    #expect(joy.contains { (180 ... 220).contains($0) })
    #expect(EmojiPalette.read("🎉").count == 3)
  }

  @Test("black, white and gray emoji give grays", arguments: ["🖤", "🤍", "💀"])
  func grays(emoji: String) {
    #expect(EmojiPalette.read(emoji) == EmojiPalette.grays)
  }

  @Test("text that draws nothing still gives colors")
  func empty() {
    #expect(EmojiPalette.read("") == EmojiPalette.grays)
    #expect(EmojiPalette.colors(for: " ").isEmpty == false)
  }
}
