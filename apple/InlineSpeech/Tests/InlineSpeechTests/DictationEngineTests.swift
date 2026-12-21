import Foundation
@testable import InlineSpeech
import Testing

@Suite(.serialized)
struct DictationEngineTests {
  private let key = "compose.dictationEngine"

  @Test func identifiersAreStable() {
    // Persisted choices and download folders use these; renaming a case resets users' choice.
    #expect(DictationEngine.allCases.map(\.rawValue) == ["cloud", "cohere", "parakeet", "tinyasr", "whisper", "apple"])
  }

  @Test func defaultsToCloud() {
    let saved = UserDefaults.standard.string(forKey: key)
    defer { UserDefaults.standard.set(saved, forKey: key) }
    UserDefaults.standard.removeObject(forKey: key)
    #expect(DictationEngine.selected == .cloud)
    UserDefaults.standard.set("gone", forKey: key)
    #expect(DictationEngine.selected == .cloud)
  }

  @Test func keepsARetiredEngineTheUserPicked() {
    let saved = UserDefaults.standard.string(forKey: key)
    defer { UserDefaults.standard.set(saved, forKey: key) }
    DictationEngine.selected = .cloud
    #expect(DictationEngine.available == [.cloud, .cohere, .parakeet, .tinyasr])
    DictationEngine.selected = .whisper
    #expect(DictationEngine.selected == .whisper)
    #expect(DictationEngine.available == [.cloud, .cohere, .parakeet, .tinyasr, .whisper])
  }

  @Test func onlyLocalEnginesDownload() {
    #expect(DictationEngine.cloud.downloadSize == nil)
    #expect(!DictationEngine.cloud.isLocal)
    #expect(DictationEngine.cohere.downloadSizeText != nil)
  }

  @Test func userLanguagesAreBaseCodesOnce() {
    #expect(SpeechLanguages.codes(from: ["fa-IR", "en-US", "zh-Hans", "en-GB", "FA"]) == ["fa", "en", "zh"])
  }
}
