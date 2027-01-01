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
  /// What the Agent knows already.
  private var told: InlineProtocol.RequestBotChatSettingsInput?

  // The new-thread box.
  private var text = ""
  private var isWriting = false
  private var newThread: InlineProtocol.AgentThreadContext?

  public init(send: @escaping Sender = AgentDraftNotice.request) {
    self.send = send
  }

  /// A message in an open chat; nil when it isn't for an Agent.
  public func writing(to botUserID: Int64?, in peer: Peer) {
    tell(botUserID.map { botUserID in
      Self.input(botUserID: botUserID, peer: peer, draft: BotDraft())
    })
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
    tell((isWriting ? newThread : nil).map { context in
      Self.input(
        botUserID: context.botUserID,
        peer: .user(id: context.botUserID),
        draft: .with { $0.newThread = context }
      )
    })
  }

  private func tell(_ input: InlineProtocol.RequestBotChatSettingsInput?) {
    guard input != told else { return }
    told = input
    guard let input else { return }
    Task { [send, log] in
      do {
        try await send(input)
      } catch {
        // It starts with the message then.
        log.debug("Agent \(input.botUserID) wasn't told about the draft: \(error)")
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
