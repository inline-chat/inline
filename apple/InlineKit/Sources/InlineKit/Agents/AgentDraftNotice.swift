import Foundation
import InlineProtocol
import Logger
import RealtimeV2

/// Tells an Agent that the person is writing to it. It starts then, and their
/// message finds it running. It hears where the message goes, never the text.
@MainActor
public final class AgentDraftNotice {
  public typealias Sender = @Sendable (InlineProtocol.RequestBotChatSettingsInput) async throws -> Void

  private let send: Sender
  private let log = Log.scoped("AgentDraftNotice")
  /// What the Agents know already.
  private var told: [InlineProtocol.RequestBotChatSettingsInput] = []

  // The new-thread box.
  private var text = ""
  private var isWriting = false
  private var newThread: InlineProtocol.AgentThreadContext?

  public init(send: @escaping Sender = AgentDraftNotice.request) {
    self.send = send
  }

  /// A message in an open chat, for these Agents.
  public func writing(to botUserIDs: [Int64], in peer: Peer) {
    tell(botUserIDs.map { Self.input(botUserID: $0, peer: peer, draft: BotDraft()) })
  }

  /// What the new thread will be made with; nil when it isn't for an Agent.
  public func newThreadChanged(_ context: InlineProtocol.AgentThreadContext?) {
    newThread = context
    tellNewThread()
  }

  /// The box shows text kept from the last time. Nobody is writing it until it
  /// changes: the box can be on screen whenever the app opens.
  public func textRestored(_ text: String) {
    self.text = text
  }

  /// Call it once the new thread's Agent is settled for this text.
  public func textChanged(_ text: String) {
    guard text != self.text else { return }
    self.text = text
    isWriting = text.contains { !$0.isWhitespace }
    tellNewThread()
  }

  /// The person picked the Agent, before or without writing.
  public func agentPicked() {
    isWriting = true
    tellNewThread()
  }

  /// The thread isn't there yet, so the Agent is asked in its DM.
  private func tellNewThread() {
    guard isWriting, let newThread else { return tell([]) }
    tell([Self.input(
      botUserID: newThread.botUserID,
      peer: .user(id: newThread.botUserID),
      draft: .with { $0.newThread = newThread }
    )])
  }

  private func tell(_ inputs: [InlineProtocol.RequestBotChatSettingsInput]) {
    let news = inputs.filter { !told.contains($0) }
    told = inputs
    for input in news {
      Task { [send, log] in
        do {
          try await send(input)
        } catch {
          // It starts with the message then.
          log.debug("Agent \(input.botUserID) wasn't told about the draft: \(error)")
        }
      }
    }
  }

  private static func input(
    botUserID: Int64,
    peer: Peer,
    draft: BotDraft
  ) -> InlineProtocol.RequestBotChatSettingsInput {
    .with {
      $0.peerID = peer.toInputPeer()
      $0.botUserID = botUserID
      $0.version = 1
      $0.draft = draft
    }
  }

  public static let request: Sender = { input in
    _ = try await Api.realtime.callRpcDirect(
      method: .requestBotChatSettings,
      input: .requestBotChatSettings(input)
    )
  }
}
