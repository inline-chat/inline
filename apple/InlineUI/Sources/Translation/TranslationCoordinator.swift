import Combine
import Foundation
import GRDB
import InlineKit
import InlineTranslation
import Logger

public enum TranslationProcessingOutcome: Sendable, Equatable {
  /// Every message is translated or doesn't need it.
  case completed
  /// Some messages may still need translating; try the same messages again later.
  case retryableFailure
  /// Translation is off for the chat, or the work was cancelled.
  case cancelled
}

/// Where translations come from and go to. The live one talks to the server and the database.
public protocol TranslationService: Sendable {
  func requestTranslations(peer: Peer, messageIDs: [Int64], language: String) async throws
  /// The message revision the stored translation was made from, if one is stored.
  func storedTranslationRevision(chatID: Int64, messageID: Int64, language: String) async throws -> Int64?
  /// Called with messages whose translations were stored, to refresh their views.
  func translationsStored(_ messages: [Message], peer: Peer) async
}

/// Translates what the user sees, once per message revision and language.
///
/// Views report the messages they display; the coordinator skips chats with translation off,
/// messages already translated or settled, and anything `TranslationPolicy` keeps as is (own
/// messages, languages the user reads). One request per batch; the same message is never in
/// two requests at once. A failure leaves messages retryable the next time they are shown.
public actor TranslationCoordinator {
  public static let shared = TranslationCoordinator.live()

  struct WorkKey: Hashable, Sendable {
    let peer: Peer
    let messageID: Int64
    let revision: Int64
    let language: String
  }

  /// Settled keys kept before starting over; re-checking is cheap (detection is cached).
  static let settledLimit = 20_000

  private let log = Log.scoped("TranslationCoordinator")
  private let service: any TranslationService
  private let isEnabled: @Sendable (Peer) -> Bool
  private let readingLanguages: ReadingLanguagesStore
  private let detections: LanguageDetectionCache
  private let timeout: Duration
  private let translating: @Sendable (_ messageIDs: [Int64], _ peer: Peer, _ active: Bool) async -> Void

  private var inFlight: Set<WorkKey> = []
  /// Translated, or kept as is by the policy.
  private var settled: Set<WorkKey> = []

  init(
    service: any TranslationService,
    isEnabled: @escaping @Sendable (Peer) -> Bool,
    readingLanguages: ReadingLanguagesStore = .shared,
    detections: LanguageDetectionCache = .shared,
    timeout: Duration = .seconds(20),
    translating: @escaping @Sendable ([Int64], Peer, Bool) async -> Void = { _, _, _ in }
  ) {
    self.service = service
    self.isEnabled = isEnabled
    self.readingLanguages = readingLanguages
    self.detections = detections
    self.timeout = timeout
    self.translating = translating
  }

  private static func live() -> TranslationCoordinator {
    let coordinator = TranslationCoordinator(
      service: LiveTranslationService(),
      isEnabled: { TranslationState.shared.isTranslationEnabled(for: $0) },
      translating: { ids, peer, active in
        await MainActor.run {
          if active {
            TranslatingStatePublisher.shared.addBatch(messageIds: ids, peerId: peer)
          } else {
            TranslatingStatePublisher.shared.removeBatch(messageIds: ids, peerId: peer)
          }
        }
      }
    )
    Task { @MainActor in
      // Turning translation off forgets the chat, so turning it on again starts fresh.
      TranslationCoordinatorWiring.stateChanges = TranslationState.shared.subject.sink { peer, enabled in
        guard !enabled else { return }
        TranslatingStatePublisher.shared.removeForPeer(peerId: peer)
        Task { await coordinator.reset(peer: peer) }
      }
    }
    return coordinator
  }

  /// Fire and forget, for views: translates displayed messages if translation is on for the chat.
  public nonisolated func messagesDisplayed(peer: Peer, messages: [FullMessage]) {
    guard !messages.isEmpty else { return }
    Task(priority: .utility) {
      _ = await self.translate(peer: peer, messages: messages)
    }
  }

  /// Translates what needs it among `messages` and waits until the translations are stored.
  public func translate(peer: Peer, messages: [FullMessage]) async -> TranslationProcessingOutcome {
    guard isEnabled(peer) else { return .cancelled }
    let reading = readingLanguages.current
    let language = reading.target.identifier

    var hasPending = false
    var candidates: [(message: Message, key: WorkKey, text: String)] = []
    for full in messages {
      let message = full.message
      guard !message.isServiceMessage, let text = message.text, !text.isEmpty else { continue }
      // Delivery may still settle without an edit; keep these retryable.
      if message.status == .sending || message.status == .failed {
        hasPending = true
        continue
      }
      let key = WorkKey(peer: peer, messageID: message.messageId, revision: message.rev, language: language)
      if settled.contains(key) { continue }
      if inFlight.contains(key) {
        hasPending = true
        continue
      }
      if let translation = full.translation(for: language), translation.msgRev >= message.rev {
        settle(key)
        continue
      }
      candidates.append((message, key, text))
    }
    guard !candidates.isEmpty else { return hasPending ? .retryableFailure : .completed }

    // Reserve before suspending so a concurrent call skips these.
    inFlight.formUnion(candidates.map(\.key))

    let results = await detections.detections(for: candidates.map {
      .init(key: .init(chatID: $0.message.chatId, messageID: $0.message.messageId, revision: $0.message.rev), text: $0.text)
    })
    var requested: [(message: Message, key: WorkKey)] = []
    for (candidate, result) in zip(candidates, results) {
      if TranslationPolicy.shouldTranslate(result.detection, isOutgoing: candidate.message.out == true, into: reading.target) {
        requested.append((candidate.message, candidate.key))
      } else {
        inFlight.remove(candidate.key)
        settle(candidate.key)
      }
    }
    guard !requested.isEmpty else { return hasPending ? .retryableFailure : .completed }

    let ids = requested.map(\.message.messageId)
    log.debug("Translating \(ids.count) messages in \(peer) into \(language)")
    await translating(ids, peer, true)

    var outcome = TranslationProcessingOutcome.retryableFailure
    var stored: [Message] = []
    do {
      let service = service
      try await withTimeout(timeout) {
        try await service.requestTranslations(peer: peer, messageIDs: ids, language: language)
      }
      try Task.checkCancellation()

      // The request completes after its updates apply; still confirm what was stored.
      for (message, key) in requested {
        let revision = try await service.storedTranslationRevision(
          chatID: message.chatId, messageID: message.messageId, language: language
        )
        if let revision, revision >= message.rev {
          stored.append(message)
          settle(key)
        }
      }
      outcome = stored.count == requested.count && !hasPending ? .completed : .retryableFailure
    } catch is CancellationError {
      outcome = .cancelled
    } catch {
      log.error("Translation request failed", error: error)
    }

    inFlight.subtract(requested.map(\.key))
    await translating(ids, peer, false)
    if !stored.isEmpty {
      await service.translationsStored(stored, peer: peer)
    }
    return outcome
  }

  /// Forgets a chat's settled messages.
  public func reset(peer: Peer) {
    settled = settled.filter { $0.peer != peer }
  }

  var inFlightCount: Int { inFlight.count }

  private func settle(_ key: WorkKey) {
    if settled.count >= Self.settledLimit { settled.removeAll(keepingCapacity: true) }
    settled.insert(key)
  }
}

@MainActor
private enum TranslationCoordinatorWiring {
  static var stateChanges: AnyCancellable?
}

enum TranslationError: Error {
  case timeout
}

private func withTimeout(_ timeout: Duration, operation: @escaping @Sendable () async throws -> Void) async throws {
  try await withThrowingTaskGroup(of: Void.self) { group in
    group.addTask { try await operation() }
    group.addTask {
      try await Task.sleep(for: timeout)
      throw TranslationError.timeout
    }
    defer { group.cancelAll() }
    try await group.next()
  }
}

struct LiveTranslationService: TranslationService {
  func requestTranslations(peer: Peer, messageIDs: [Int64], language: String) async throws {
    try await Api.realtime.send(.translateMessages(peerId: peer, messageIds: messageIDs, language: language))
  }

  func storedTranslationRevision(chatID: Int64, messageID: Int64, language: String) async throws -> Int64? {
    try await AppDatabase.shared.reader.read { db in
      try Translation
        .filter(Column("messageId") == messageID)
        .filter(Column("chatId") == chatID)
        .filter(Column("language") == language)
        .fetchOne(db)?
        .msgRev
    }
  }

  func translationsStored(_ messages: [Message], peer: Peer) async {
    for message in messages {
      await MessagesPublisher.shared.messageUpdated(message: message, peer: peer, animated: true)
    }
  }
}
