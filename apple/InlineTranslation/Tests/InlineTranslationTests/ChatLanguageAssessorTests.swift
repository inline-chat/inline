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

  @Test("two foreign messages never decide, even in a new chat")
  func minimum() {
    #expect(!assessor.assess([incoming(.japanese), incoming(.japanese)], reading: englishReader).suggestsTranslation)
    #expect(assessor.assess(Array(repeating: incoming(.japanese), count: 3), reading: englishReader).suggestsTranslation)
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
