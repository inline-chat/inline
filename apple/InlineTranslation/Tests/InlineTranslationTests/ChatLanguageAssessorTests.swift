import Testing
@testable import InlineTranslation

@Suite("ChatLanguageAssessor")
struct ChatLanguageAssessorTests {
  let assessor = ChatLanguageAssessor()
  let englishReader = ReadingLanguages(target: .english)
  let bilingualReader = ReadingLanguages(target: .english, readable: [.persian])

  private func incoming(_ tag: LanguageTag?) -> ChatLanguageSample {
    ChatLanguageSample(detection: tag.map { LanguageDetection(outcome: .detected($0), confidence: 1) } ?? LanguageDetection(outcome: .tooShort), isOutgoing: false)
  }

  private func conclusive(_ tag: LanguageTag) -> ChatLanguageSample {
    ChatLanguageSample(detection: LanguageDetection(outcome: .detected(tag), confidence: 0.99, isConclusive: true), isOutgoing: false)
  }

  private func outgoing(_ tag: LanguageTag) -> ChatLanguageSample {
    ChatLanguageSample(detection: LanguageDetection(outcome: .detected(tag), confidence: 1), isOutgoing: true)
  }

  @Test("one stray foreign message is not enough")
  func strayMessage() {
    let samples = Array(repeating: incoming(.english), count: 8) + [incoming(.persian)] + Array(repeating: incoming(.english), count: 3)
    #expect(!assessor.assess(samples, reading: englishReader).suggestsTranslation)
  }

  @Test("a mostly foreign chat suggests translation and names the language")
  func foreignChat() {
    let samples = [incoming(.english), incoming(.persian), incoming(.persian), incoming(.english), incoming(.persian), incoming(.persian)]
    let assessment = assessor.assess(samples, reading: englishReader)
    #expect(assessment.suggestsTranslation)
    #expect(assessment.foreignLanguage == .persian)
    #expect(assessment.foreignCount == 4)
  }

  @Test("half is not most")
  func half() {
    let samples = [incoming(.english), incoming(.persian), incoming(.persian), incoming(.english), incoming(.persian), incoming(.english)]
    #expect(!assessor.assess(samples, reading: englishReader).suggestsTranslation)
  }

  @Test("two foreign messages that aren't conclusive don't decide")
  func minimum() {
    #expect(!assessor.assess([incoming(.japanese), incoming(.japanese)], reading: englishReader).suggestsTranslation)
    #expect(assessor.assess(Array(repeating: incoming(.japanese), count: 3), reading: englishReader).suggestsTranslation)
  }

  @Test("a new chat qualifies on one or two conclusive messages")
  func newChat() {
    #expect(assessor.assess([conclusive(.simplifiedChinese)], reading: englishReader).suggestsTranslation)
    #expect(assessor.assess([outgoing(.english), conclusive(LanguageTag("es")!), outgoing(.english), conclusive(LanguageTag("es")!)], reading: englishReader).suggestsTranslation)
    // A short hello alongside it is still a new chat.
    #expect(assessor.assess([incoming(nil), conclusive(LanguageTag("es")!)], reading: englishReader).suggestsTranslation)
    // Emoji and links don't make a chat older.
    let emoji = ChatLanguageSample(detection: LanguageDetection(outcome: .noLanguage), isOutgoing: false)
    #expect(assessor.assess([emoji, emoji, emoji, conclusive(LanguageTag("es")!)], reading: englishReader).suggestsTranslation)
  }

  @Test("a new chat doesn't qualify when a message is readable, inconclusive, or the chat has more")
  func newChatNegatives() {
    #expect(!assessor.assess([incoming(.english), conclusive(LanguageTag("es")!)], reading: englishReader).suggestsTranslation)
    #expect(!assessor.assess([conclusive(LanguageTag("es")!), incoming(LanguageTag("es")!)], reading: englishReader).suggestsTranslation)
    #expect(!assessor.assess([conclusive(.persian)], reading: bilingualReader).suggestsTranslation)
    // Three messages from others, even short ones, is past new: the usual rule applies.
    #expect(!assessor.assess([incoming(nil), incoming(nil), conclusive(LanguageTag("es")!)], reading: englishReader).suggestsTranslation)
    #expect(!assessor.assess([incoming(.english), conclusive(LanguageTag("es")!), conclusive(LanguageTag("es")!)], reading: englishReader).suggestsTranslation)
  }

  @Test("a chat that turns foreign is offered once foreign messages are most of the recent ones")
  func turnsForeign() {
    let english = Array(repeating: incoming(.english), count: 10)
    #expect(!assessor.assess(english + Array(repeating: incoming(.traditionalChinese), count: 2), reading: englishReader).suggestsTranslation)
    #expect(assessor.assess(english + Array(repeating: incoming(.traditionalChinese), count: 11), reading: englishReader).suggestsTranslation)
  }

  @Test("English chats are offered to a Persian reader; an English keyboard doesn't make English readable")
  func englishForPersianReader() {
    let persianReader = ReadingLanguages(target: .persian)
    let assessment = assessor.assess(Array(repeating: incoming(.english), count: 4), reading: persianReader)
    #expect(assessment.suggestsTranslation)
    #expect(assessment.foreignLanguage == .english)
  }

  @Test("a bilingual reader is never offered their other language")
  func bilingual() {
    let samples = Array(repeating: incoming(.persian), count: 10)
    let assessment = assessor.assess(samples, reading: bilingualReader)
    #expect(!assessment.suggestsTranslation)
    #expect(assessment.foreignLanguage == nil)
  }

  @Test("the user's own messages and short replies don't count")
  func ignoresOwnAndShort() {
    let samples = [outgoing(.persian), outgoing(.persian), outgoing(.persian), incoming(nil), incoming(nil), incoming(.english)]
    let assessment = assessor.assess(samples, reading: englishReader)
    #expect(!assessment.suggestsTranslation)
    #expect(assessment.consideredCount == 1)
  }

  @Test("an empty chat suggests nothing")
  func empty() {
    #expect(assessor.assess([], reading: englishReader) == .none)
  }

  @Test("only the recent window counts")
  func window() {
    let old = Array(repeating: incoming(.persian), count: 10)
    let recent = Array(repeating: incoming(.english), count: 20)
    #expect(!assessor.assess(old + recent, reading: englishReader).suggestsTranslation)
  }

  @Test("the most common foreign language wins; ties go to the most recent")
  func dominantLanguage() {
    let samples = [incoming(.arabic), incoming(.persian), incoming(.persian), incoming(.arabic)]
    #expect(assessor.assess(samples, reading: englishReader).foreignLanguage == .arabic)
  }
}
