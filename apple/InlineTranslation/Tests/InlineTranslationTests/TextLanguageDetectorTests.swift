import Testing
@testable import InlineTranslation

@Suite("TextLanguageDetector")
struct TextLanguageDetectorTests {
  let detector = TextLanguageDetector()

  @Test("detects full sentences in many languages", arguments: [
    ("Can you take a look at the PR before standup tomorrow?", "en"),
    ("Kannst du dir den PR vor dem Standup morgen anschauen?", "de"),
    ("Você pode revisar o PR antes da reunião de amanhã?", "pt"),
    ("¿Puedes revisar el PR antes de la reunión de mañana?", "es"),
    ("Tu peux regarder la PR avant le point de demain ?", "fr"),
    ("Можешь посмотреть PR до завтрашнего созвона?", "ru"),
    ("هل يمكنك مراجعة طلب الدمج قبل اجتماع الغد؟", "ar"),
    ("明日の会議の前にPRを確認してもらえますか？", "ja"),
    ("내일 회의 전에 PR 좀 봐줄 수 있어요?", "ko"),
    ("我已经推送了修复，几分钟后测试环境就会更新", "zh-Hans"),
    ("我已經推送了修復，幾分鐘後測試環境就會更新", "zh-Hant"),
  ])
  func sentences(text: String, expected: String) {
    #expect(detector.detect(text).language?.identifier == expected)
  }

  @Test("a full sentence is conclusive; a short or hesitant one isn't", arguments: [
    ("¿Puedes revisar el PR antes de la reunión de mañana?", true),
    ("我已经推送了修复，几分钟后测试环境就会更新", true),
    ("내일 회의 전에 PR 좀 봐줄 수 있어요?", true),
    ("Можешь посмотреть PR до завтрашнего созвона?", true),
    ("Можешь глянуть PR завтра?", false),
    ("Lass uns das Meeting verschieben", false),
    ("明天开会吗", false),
  ])
  func conclusive(text: String, expected: Bool) {
    let detection = detector.detect(text)
    #expect(detection.isConclusive == expected, "\(text): \(detection)")
  }

  @Test("tells casual Persian from Arabic and Urdu", arguments: [
    "میشه قبل جلسه فردا یه نگاه به PR بندازی؟",
    "فیکس رو پوش کردم، چند دقیقه دیگه روی استیجینگ میاد",
    "من الان دارم روش کار میکنم",
    "خواستی بیای شیر هم بگیر نداریم",
    "چطور ack رو disable کنم؟ دابل کلیک میخوام متن رو سلکت کنم",
  ])
  func persian(text: String) {
    #expect(detector.detect(text).language == .persian)
  }

  @Test("keeps Urdu as Urdu")
  func urdu() {
    #expect(detector.detect("کیا آپ کل کی میٹنگ سے پہلے پی آر دیکھ سکتے ہیں؟").language == .urdu)
  }

  @Test("short replies are too short, not guessed", arguments: ["ok", "lol", "thanks!", "merci", "danke!", "ممنون", "好的", "收到", "sure, Mohammad"])
  func shortReplies(text: String) {
    #expect(detector.detect(text).outcome == .tooShort)
  }

  @Test("emoji, numbers, links and code have no language", arguments: [
    "👍", "😂😂😂", "+1", "12:30", "https://github.com/inline-chat/inline/pull/257", "`bun run check`", "#61552",
  ])
  func noLanguage(text: String) {
    #expect(detector.detect(text).outcome == .noLanguage)
  }

  @Test("records the script of short replies, for script-based translation")
  func shortScript() {
    #expect(detector.detect("ممنون").script == .arabic)
    #expect(detector.detect("ok").script == .latin)
  }

  @Test("an English message with a Chinese name stays English")
  func nameInEnglish() {
    #expect(detector.detect("Talked to 葉淑惠 about the invoice, she'll send it today").language == .english)
  }

  @Test("kana means Japanese and Hangul means Korean, even when short of a sentence")
  func cjkScripts() {
    #expect(detector.detect("了解です、ありがとう").language == .japanese)
    #expect(detector.detect("감사합니다 알겠어요").language == .korean)
  }
}
