import CTinyASR
import Foundation
@testable import InlineSpeech
import Testing

struct TinyASRTests {
  @Test func linksTheLibraryVersionTheModelsWerePinnedFor() {
    // Model files are downloaded from the commit vendor/tinyasr was built from; a library bump needs both.
    #expect(tinyasr_version() == 9)
  }

  @Test func linksTheLanguageIdentifier() {
    #expect(tinylid_load(nil, 0) == nil)
  }

  @Test func coversEveryUserLanguageAPackWrites() {
    let user = TinyASRLanguages(codes: SpeechLanguages.codes(from: ["en-US", "fa-IR", "ja-JP", "ru", "en-GB", "de-DE", "uk"]))
    #expect(user.codes == ["en", "fa", "ru", "de"])
    #expect(user.packs == [.enRuUk, .enFa, .frDe])
    #expect(user.needsIdentification)
  }

  @Test func sendsEnglishToTheBestEnglishPack() {
    let persian = TinyASRLanguages(codes: SpeechLanguages.codes(from: ["fa-IR", "en-US"]))
    #expect(persian.pack(for: "fa") == .enFa)
    #expect(persian.pack(for: "en") == .enRuUk)
    #expect(TinyASRLanguages(codes: SpeechLanguages.codes(from: ["en-US"])).packs == [.enRuUk])
  }

  @Test func oneLanguageSkipsIdentification() {
    let english = TinyASRLanguages(codes: SpeechLanguages.codes(from: ["en-US", "ja-JP"]))
    #expect(english.codes == ["en"])
    #expect(!english.needsIdentification)
    #expect(TinyASRLanguages(codes: SpeechLanguages.codes(from: ["ja-JP"])).codes == ["en"])
    #expect(english.downloadSize == TinyASRPack.enRuUk.downloadSize + 1_900_000)
  }

  @Test func gunzipsWhatTheModelHostServes() throws {
    let source = FileManager.default.temporaryDirectory.appendingPathComponent("tinyasr-\(UUID()).bin")
    defer { try? FileManager.default.removeItem(at: source) }
    let payload = Data((0 ..< 200_000).map { UInt8(truncatingIfNeeded: $0 * 31 % 251) })
    try payload.write(to: source)
    let gzip = Process()
    gzip.executableURL = URL(fileURLWithPath: "/usr/bin/gzip")
    gzip.arguments = ["-kN", source.path]
    try gzip.run()
    gzip.waitUntilExit()
    let zipped = source.appendingPathExtension("gz")
    defer { try? FileManager.default.removeItem(at: zipped) }
    #expect(try TinyASRDownload.gunzip(Data(contentsOf: zipped)) == payload)
  }

  @Test func rejectsNonGzip() {
    #expect(throws: (any Error).self) { try TinyASRDownload.gunzip(Data(repeating: 7, count: 64)) }
  }
}
