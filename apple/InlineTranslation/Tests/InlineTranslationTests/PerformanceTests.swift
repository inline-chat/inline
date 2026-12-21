import Foundation
import Testing
@testable import InlineTranslation

@Suite("Performance")
struct PerformanceTests {
  @Test("detects a screenful of messages in a few milliseconds")
  func detectionCost() {
    let detector = TextLanguageDetector()
    let texts = [
      "Can you take a look at the PR before standup tomorrow?",
      "فیکس رو پوش کردم، چند دقیقه دیگه روی استیجینگ میاد",
      "我已經推送了修復，幾分鐘後測試環境就會更新",
      "ok", "👍", "https://inline.chat/docs",
    ]
    _ = detector.detect(texts[0]) // warm the recognizer's model
    // The fastest of several rounds: a busy machine slows some rounds, not the code.
    let clock = ContinuousClock()
    let fastest = (0 ..< 8).map { _ in
      clock.measure { for _ in 0 ..< 10 { for text in texts { _ = detector.detect(text) } } }
    }.min()!
    let perMessage = fastest / 60
    print("detection: \(perMessage) per message")
    // About 0.2 ms locally. The bound catches a real regression (a model reload per message),
    // not runner noise.
    #expect(perMessage < .milliseconds(5), "\(perMessage) per message")
  }
}
