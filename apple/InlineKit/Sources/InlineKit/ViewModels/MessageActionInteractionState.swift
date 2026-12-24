import Combine
import Foundation
import InlineProtocol
import Logger

@MainActor
public final class MessageActionInteractionState {
  public static let shared = MessageActionInteractionState()

  public struct LoadingKey: Hashable, Sendable {
    public let peerId: Peer
    public let messageId: Int64
    public let rev: Int64
    public let actionId: String

    public init(peerId: Peer, messageId: Int64, rev: Int64, actionId: String) {
      self.peerId = peerId
      self.messageId = messageId
      self.rev = rev
      self.actionId = actionId.trimmingCharacters(in: .whitespacesAndNewlines)
    }
  }

  public struct AnswerEvent: Sendable {
    public let key: LoadingKey
    public let interactionId: Int64
    public let toastText: String?
    /// A bot's `alert` response, shown as a dialog.
    public let alert: MessageActionAlertContent?
    /// A bot's `open_url` response, opened if it arrives soon enough after `pressedAt`.
    public let openURL: BotResponseOpenURL?
    /// When the press happened on this device.
    public let pressedAt: Date

    public init(
      key: LoadingKey,
      interactionId: Int64,
      toastText: String?,
      alert: MessageActionAlertContent? = nil,
      openURL: BotResponseOpenURL? = nil,
      pressedAt: Date = Date()
    ) {
      self.key = key
      self.interactionId = interactionId
      self.toastText = toastText
      self.alert = alert
      self.openURL = openURL
      self.pressedAt = pressedAt
    }
  }

  public let loadingPublisher = CurrentValueSubject<Set<LoadingKey>, Never>([])
  public let answeredPublisher = PassthroughSubject<AnswerEvent, Never>()

  private let log = Log.scoped("MessageActionInteractionState")

  private struct PendingFinish: Sendable {
    let toastText: String?
    let alert: MessageActionAlertContent?
    let openURL: BotResponseOpenURL?
    let caughtUpFrom: Date?
    let receivedAt = Date()
  }

  private struct ControlHandler {
    let pressedAt: Date
    /// How long after the press an answer still counts; nil is as long as the app runs.
    let window: TimeInterval?
    let openURL: (@MainActor (BotResponseOpenURL) -> Void)?
    let answer: @MainActor (String?, MessageActionAlertContent?) -> Void

    @MainActor func handle(_ finish: PendingFinish) {
      answer(finish.toastText, finish.alert)
      if let open = finish.openURL { openURL?(open) }
    }
  }

  private var loading: Set<LoadingKey> = []
  private var pressedAtByKey: [LoadingKey: Date] = [:]
  private var keyByInteraction: [Int64: LoadingKey] = [:]
  private var interactionByKey: [LoadingKey: Int64] = [:]
  private var pendingFinishByInteraction: [Int64: PendingFinish] = [:]
  /// Oldest first, so the buffer of answers nothing claimed stays bounded.
  private var pendingFinishOrder: [Int64] = []
  private static let maximumPendingFinishes = 64
  /// Answers to presses with no message button to show them: agent controls (Stop, Resume) and
  /// buttons on a notification.
  private var controlHandlers: [Int64: ControlHandler] = [:]
  /// How long a notification's button waits for its answer. Numbers repeat between bots, so a
  /// later answer under the same one is likely another bot's.
  nonisolated static let notificationAnswerWindow: TimeInterval = 120
  /// How far the server's clock is ahead of this device's, once known.
  private let serverClockOffset: () -> Int64?

  init(serverClockOffset: @escaping () -> Int64? = { InlineProtocolServerClockOffset.shared.offsetMilliseconds }) {
    self.serverClockOffset = serverClockOffset
  }

  @discardableResult
  public func begin(key: LoadingKey) -> Bool {
    guard !key.actionId.isEmpty else {
      return false
    }

    guard !loading.contains(key) else {
      return false
    }

    loading.insert(key)
    pressedAtByKey[key] = Date()
    loadingPublisher.send(loading)
    return true
  }

  public func attachInteractionId(_ interactionId: Int64, for key: LoadingKey) {
    guard interactionId > 0 else {
      // Nobody got this press, so no answer will come to stop the spinner.
      fail(key: key)
      return
    }

    if let previousKey = keyByInteraction[interactionId], previousKey != key {
      interactionByKey.removeValue(forKey: previousKey)
      loading.remove(previousKey)
    }

    // The newest press under a number gets its answer, not a notification's from before.
    if controlHandlers[interactionId]?.window != nil { controlHandlers.removeValue(forKey: interactionId) }
    keyByInteraction[interactionId] = key
    interactionByKey[key] = interactionId
    loading.insert(key)
    loadingPublisher.send(loading)

    if let pendingFinish = takePendingFinish(interactionId, pressedAt: pressedAtByKey[key] ?? .distantPast) {
      complete(
        interactionId: interactionId,
        key: key,
        toastText: pendingFinish.toastText,
        alert: pendingFinish.alert,
        openURL: pendingFinish.openURL
      )
    }
    dropUnclaimedCatchUp()
  }

  /// Catch-up also brings answers to old presses and to presses on other devices. Those are
  /// ignored: with `caughtUpFrom`, when the server recorded it, an answer counts only for a
  /// press this device waits for, and only if it came after that press.
  public func finish(
    interactionId: Int64,
    toastText: String? = nil,
    alert: MessageActionAlertContent? = nil,
    openURL: BotResponseOpenURL? = nil,
    caughtUpFrom: Date? = nil
  ) {
    guard interactionId > 0 else {
      return
    }

    if let control = controlHandlers[interactionId] {
      if isAnswer(from: caughtUpFrom, before: control.pressedAt) {
        // A notification's press can share its number with an earlier one in a chat, which this may answer.
        guard control.window != nil else { return }
      } else {
        controlHandlers.removeValue(forKey: interactionId)
        let finish = PendingFinish(toastText: toastText, alert: alert, openURL: openURL, caughtUpFrom: caughtUpFrom)
        if isInWindow(finish, of: control) {
          control.handle(finish)
          return
        }
      }
    }
    guard let key = keyByInteraction[interactionId] else {
      if caughtUpFrom != nil {
        guard awaitsInteractionId else { return }
        if let kept = pendingFinishByInteraction[interactionId], kept.caughtUpFrom == nil { return }
      }
      bufferFinish(
        interactionId,
        PendingFinish(toastText: toastText, alert: alert, openURL: openURL, caughtUpFrom: caughtUpFrom)
      )
      log.trace("Buffered finish for interaction \(interactionId) before mapping was attached")
      return
    }

    guard !isAnswer(from: caughtUpFrom, before: pressedAtByKey[key] ?? .distantPast) else { return }
    complete(interactionId: interactionId, key: key, toastText: toastText, alert: alert, openURL: openURL)
  }

  /// Numbers repeat between bots, and an answer names neither its bot nor its message. One the
  /// server recorded before the press belongs to another. Its dates are whole seconds and the
  /// offset is an estimate, hence the few seconds.
  private func isAnswer(from recordedAt: Date?, before pressedAt: Date) -> Bool {
    guard let recordedAt, let offset = serverClockOffset() else { return false }
    return recordedAt < pressedAt.addingTimeInterval(TimeInterval(offset) / 1_000 - 5)
  }

  /// Catch-up brings an answer long after the bot gave it when this device was asleep or offline,
  /// so there the server's time counts. `isAnswer(from:before:)` rules out one from before the press.
  private func isInWindow(_ finish: PendingFinish, of control: ControlHandler) -> Bool {
    guard let window = control.window else { return true }
    if let recordedAt = finish.caughtUpFrom, let offset = serverClockOffset() {
      return recordedAt.addingTimeInterval(-TimeInterval(offset) / 1_000).timeIntervalSince(control.pressedAt) <= window
    }
    return (0 ... window).contains(finish.receivedAt.timeIntervalSince(control.pressedAt))
  }

  private func takePendingFinish(_ interactionId: Int64, pressedAt: Date) -> PendingFinish? {
    guard let pending = pendingFinishByInteraction.removeValue(forKey: interactionId) else { return nil }
    pendingFinishOrder.removeAll { $0 == interactionId }
    return isAnswer(from: pending.caughtUpFrom, before: pressedAt) ? nil : pending
  }

  /// Shows the bot's answer to an agent control (Stop, Resume) or a notification's button through
  /// `handler`: the reply can arrive before or after the call returns its interaction. With
  /// `window`, answers from before the press or later than that after it are left out.
  public func expectControlAnswer(
    _ interactionId: Int64,
    pressedAt: Date = Date(),
    within window: TimeInterval? = nil,
    openURL: (@MainActor (BotResponseOpenURL) -> Void)? = nil,
    handler: @escaping @MainActor (String?, MessageActionAlertContent?) -> Void
  ) {
    guard interactionId > 0 else { return }
    let control = ControlHandler(pressedAt: pressedAt, window: window, openURL: openURL, answer: handler)
    if let pending = takePendingFinish(interactionId, pressedAt: pressedAt), isInWindow(pending, of: control) {
      control.handle(pending)
      return
    }
    controlHandlers[interactionId] = control
    if controlHandlers.count > Self.maximumPendingFinishes,
       let oldest = controlHandlers.min(by: { $0.value.pressedAt < $1.value.pressedAt })?.key
    {
      controlHandlers.removeValue(forKey: oldest)
    }
  }

  private func bufferFinish(_ interactionId: Int64, _ finish: PendingFinish) {
    if pendingFinishByInteraction.updateValue(finish, forKey: interactionId) == nil {
      pendingFinishOrder.append(interactionId)
    }
    while pendingFinishOrder.count > Self.maximumPendingFinishes {
      pendingFinishByInteraction.removeValue(forKey: pendingFinishOrder.removeFirst())
    }
  }

  /// A press is on its way and the server hasn't said yet which interaction it is.
  private var awaitsInteractionId: Bool {
    loading.contains { interactionByKey[$0] == nil }
  }

  /// Numbers repeat between bots, so an answer from catch-up must not stay for a later press.
  private func dropUnclaimedCatchUp() {
    guard !awaitsInteractionId else { return }
    pendingFinishByInteraction = pendingFinishByInteraction.filter { $0.value.caughtUpFrom == nil }
    pendingFinishOrder.removeAll { pendingFinishByInteraction[$0] == nil }
  }

  public func fail(key: LoadingKey) {
    if let interactionId = interactionByKey.removeValue(forKey: key) {
      keyByInteraction.removeValue(forKey: interactionId)
      pendingFinishByInteraction.removeValue(forKey: interactionId)
    }

    pressedAtByKey.removeValue(forKey: key)
    if loading.remove(key) != nil {
      loadingPublisher.send(loading)
    }
    dropUnclaimedCatchUp()
  }

  public func isLoading(key: LoadingKey) -> Bool {
    loading.contains(key)
  }

  public func loadingActionIds(peerId: Peer, messageId: Int64, rev: Int64) -> Set<String> {
    Set(
      loading
        .filter { $0.peerId == peerId && $0.messageId == messageId && $0.rev == rev }
        .map(\.actionId)
    )
  }

  private func complete(
    interactionId: Int64,
    key: LoadingKey,
    toastText: String?,
    alert: MessageActionAlertContent? = nil,
    openURL: BotResponseOpenURL? = nil
  ) {
    keyByInteraction.removeValue(forKey: interactionId)
    interactionByKey.removeValue(forKey: key)
    loading.remove(key)
    // No press on record (state was reset): too old to open anything.
    let pressedAt = pressedAtByKey.removeValue(forKey: key) ?? .distantPast
    loadingPublisher.send(loading)

    answeredPublisher.send(
      AnswerEvent(
        key: key,
        interactionId: interactionId,
        toastText: toastText,
        alert: alert,
        openURL: openURL,
        pressedAt: pressedAt
      )
    )
  }
}
