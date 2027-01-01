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

  public init(send: @escaping Sender = AgentDraftNotice.request) {
    self.send = send
  }

  /// A message in an open chat; nil when it isn't for an Agent.
  public func writing(to botUserID: Int64?, in peer: Peer) {
    tell(botUserID.map { botUserID in
      Self.input(botUserID: botUserID, peer: peer, draft: BotDraft())
    })
  }

  /// The first message of a new thread, made with `context`; nil when it isn't
  /// for an Agent. The thread isn't there yet, so the Agent is asked in its DM.
  public func writing(newThread context: InlineProtocol.AgentThreadContext?) {
    tell(context.map { context in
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
