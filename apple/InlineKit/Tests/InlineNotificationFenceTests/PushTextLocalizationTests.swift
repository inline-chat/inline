import InlineNotificationFence
import Testing

@Suite struct PushTextLocalizationTests {
  let german: [String: String] = [
    "🖼️ Photo": "🖼️ Foto",
    "%@ invited you to chat on Inline": "%@ hat dich zu Inline eingeladen",
    "%1$@ reacted %2$@ to \"%3$@\"": "%1$@ hat mit %2$@ auf „%3$@“ reagiert",
    "%@ joined": "%1$@ und %2$@ sind beigetreten",
    "%@ left": "%@ ist gegangen (%d)",
  ]

  func localize(_ english: String, _ loc: PushTextLoc?) -> String {
    PushTextLocalization.localize(english, loc: loc) { german[$0] }
  }

  @Test func translatesFixedText() {
    #expect(localize("🖼️ Photo", PushTextLoc(key: "🖼️ Photo")) == "🖼️ Foto")
  }

  @Test func keepsTheSenderPrefix() {
    #expect(localize("Dena: 🖼️ Photo", PushTextLoc(key: "🖼️ Photo")) == "Dena: 🖼️ Foto")
  }

  @Test func fillsArgumentsInTranslatedOrder() {
    #expect(
      localize("Mo invited you to chat on Inline", PushTextLoc(key: "%@ invited you to chat on Inline", args: ["Mo"]))
        == "Mo hat dich zu Inline eingeladen"
    )
    #expect(
      localize("Dena reacted 👍 to \"ship it\"", PushTextLoc(key: "%1$@ reacted %2$@ to \"%3$@\"", args: ["Dena", "👍", "ship it"]))
        == "Dena hat mit 👍 auf „ship it“ reagiert"
    )
  }

  @Test func leavesEnglishWhenItCannotMatch() {
    // Truncated by the server, untranslated, or no loc at all.
    #expect(localize("Dena: 🖼️ Pho…", PushTextLoc(key: "🖼️ Photo")) == "Dena: 🖼️ Pho…")
    #expect(localize("🎥 Video", PushTextLoc(key: "🎥 Video")) == "🎥 Video")
    #expect(localize("hello", nil) == "hello")
  }

  @Test func leavesEnglishWhenATranslationAsksForMoreThanTheServerSent() {
    // String(format:) would read past the arguments here and crash the extension.
    #expect(localize("Mo joined", PushTextLoc(key: "%@ joined", args: ["Mo"])) == "Mo joined")
    #expect(localize("Mo left", PushTextLoc(key: "%@ left", args: ["Mo"])) == "Mo left")
  }
}
