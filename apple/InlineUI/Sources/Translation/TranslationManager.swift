import Foundation
import GRDB
import InlineKit
import InlineProtocol
import InlineTranslation
import Logger

actor TranslationManager {
  static let shared = TranslationManager()
  private let log = Log.scoped("TranslationManager")
  private let db = AppDatabase.shared
  private let realtimeV2 = Api.realtime

  // Cache for pending translation requests to avoid duplicates
  private var pendingTranslations: Set<Int64> = []

  private init() {}

  /// Request translations for a set of messages
  /// - Parameters:
  ///   - messages: Messages to check for translation
  ///   - chatId: ID of the chat containing the messages
  ///   - peerId: Peer ID for the chat
  func requestTranslations(messages: [InlineKit.Message], chatId: Int64, peerId: InlineKit.Peer) async throws {
    let targetLanguage = UserLocale.getCurrentLanguage()
    log.debug("Requesting translations for \(messages.count) messages in \(targetLanguage)")

    try await realtimeV2.send(.translateMessages(
      peerId: peerId,
      messageIds: messages.map(\.messageId),
      language: targetLanguage
    ))
    log.debug("Successfully sent translation request to API")
  }

  /// Messages from others in a language the user doesn't read, without a current translation.
  /// See `TranslationPolicy`.
  func filterMessagesNeedingTranslation(
    messages: [FullMessage],
    targetLanguage: String
  ) async throws -> [InlineKit.Message] {
    log.debug("Filtering \(messages.count) messages for translation needs")

    let reading = ReadingLanguagesStore.shared.current
    var messagesNeedingTranslation: [InlineKit.Message] = []

    for fullMessage in messages {
      let message = fullMessage.message

      guard let text = message.text, !text.isEmpty else { continue }

      if let translation = fullMessage.translation(for: targetLanguage) {
        let messageRevision = message.rev
        let translationMsgRevision = translation.msgRev
        if messageRevision > translationMsgRevision {
          log.trace("Translation is older than message edit, translating message \(message.messageId)")
        } else {
          log.trace("Translation already exists for message \(message.messageId), skipping")
          continue
        }
      }

      let key = LanguageDetectionCache.Key(chatID: message.chatId, messageID: message.messageId, revision: message.rev)
      let detection = await LanguageDetectionCache.shared.detection(for: .init(key: key, text: text)).detection
      if TranslationPolicy.shouldTranslate(detection, isOutgoing: message.out == true, reading: reading) {
        messagesNeedingTranslation.append(message)
      }
    }

    log.debug("Found \(messagesNeedingTranslation.count) messages needing translation")
    return messagesNeedingTranslation
  }

  /// Get translation for a message
  func getTranslation(messageId: Int64, chatId: Int64, language: String) async throws -> Translation? {
    try await db.reader.read { db in
      try Translation
        .filter(Column("messageId") == messageId)
        .filter(Column("chatId") == chatId)
        .filter(Column("language") == language)
        .fetchOne(db)
    }
  }
}
