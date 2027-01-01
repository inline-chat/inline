import Foundation
import InlineProtocol

/// Output mode from Agent Settings: the agent-wide default and per-thread
/// overrides. Changes apply optimistically and revert when the server rejects them.
public extension AgentWorkStateStore {
  /// Refreshes the bot's runtime and default. The cached values render meanwhile.
  func loadAgentSettings(botUserID: Int64) async {
    guard botUserID > 0, let owner = try? beginOutputModeRequest() else { return }
    await loadAgentSettings(botUserID: botUserID, owner: owner)
  }

  private func loadAgentSettings(botUserID: Int64, owner: OutputModeRequestOwner) async {
    // The runtime also carries status, and mirrors the default for servers
    // without the settings read.
    if case let .getAgentRuntime(result)? = try? await callOutputModeRPC(
      method: .getAgentRuntime,
      input: .getAgentRuntime(.with { $0.botUserID = botUserID }),
      owner: owner
    ), result.hasRuntime {
      apply(runtime: result.runtime)
    }
    // Settings exist for every owned bot and win over the mirror.
    if case let .getAgentSettings(result)? = try? await callOutputModeRPC(
      method: .getAgentSettings,
      input: .getAgentSettings(.with { $0.botUserID = botUserID }),
      owner: owner
    ), result.hasSettings {
      apply(settings: result.settings, botUserID: botUserID)
    }
  }

  /// The bot's settings, plus whether a bot without a runtime declares the
  /// Output setting, for its profile in Settings.
  func loadBotSettings(botUserID: Int64) async {
    guard botUserID > 0, let owner = try? beginOutputModeRequest() else { return }
    await loadAgentSettings(botUserID: botUserID, owner: owner)
    await loadOutputModeDeclaration(botUserID: botUserID, owner: owner)
  }

  /// The bot's default and this chat's override, for a chat's Agent Settings.
  func loadOutputModes(peer: Peer, botUserID: Int64) async {
    guard botUserID > 0, let owner = try? beginOutputModeRequest() else { return }
    await loadAgentSettings(botUserID: botUserID, owner: owner)
    await loadParticipations(peer: peer, owner: owner)
  }

  /// Everything the Output row in a direct chat's info needs: the bot's
  /// default, whether a bot without a runtime declares the setting, and this
  /// chat's override.
  func loadDirectChatOutputModes(botUserID: Int64) async {
    guard botUserID > 0, let owner = try? beginOutputModeRequest() else { return }
    await loadAgentSettings(botUserID: botUserID, owner: owner)
    await loadOutputModeDeclaration(botUserID: botUserID, owner: owner)
    await loadParticipations(peer: .user(id: botUserID), owner: owner)
  }

  /// Capabilities are per chat, so this reads them in the viewer's direct
  /// chat with the bot.
  private func loadOutputModeDeclaration(botUserID: Int64, owner: OutputModeRequestOwner) async {
    guard !runtimeBotUserIDs.contains(botUserID),
          case let .getPeerBots(result)? = try? await callOutputModeRPC(
            method: .getPeerBots,
            input: .getPeerBots(.with { $0.peerID = Peer.user(id: botUserID).toInputPeer() }),
            owner: owner
          )
    else { return }
    let declares = result.bots.contains { peerBot in
      peerBot.hasBot && peerBot.bot.id == botUserID && peerBot.capabilities.contains { $0.kind == .outputMode }
    }
    setDeclaresOutputMode(declares, botUserID: botUserID)
  }

  private func loadParticipations(peer: Peer, owner: OutputModeRequestOwner) async {
    if case let .getAgentParticipations(result)? = try? await callOutputModeRPC(
      method: .getAgentParticipations,
      input: .getAgentParticipations(.with { $0.peerID = peer.toInputPeer() }),
      owner: owner
    ) {
      result.participations.forEach { apply(participation: $0) }
    }
  }

  func updateDefaultOutputMode(_ mode: AgentThreadOutputMode, botUserID: Int64) async throws {
    let owner = try beginOutputModeRequest()
    // The stored value, not the Detailed fallback: a bot whose default never
    // loaded must stay unknown after a failure, not read as already Detailed.
    let previous = storedDefaultOutputMode(botUserID: botUserID)
    setDefaultOutputMode(mode, botUserID: botUserID)
    do {
      let response = try await callOutputModeRPC(
        method: .updateAgentSettings,
        input: .updateAgentSettings(.with {
          $0.botUserID = botUserID
          $0.defaultOutputMode = mode.protocolValue
        }),
        owner: owner
      )
      guard case let .updateAgentSettings(result)? = response else { return }
      if result.hasSettings {
        apply(settings: result.settings, botUserID: botUserID)
      } else if result.hasRuntime {
        apply(runtime: result.runtime)
      }
    } catch {
      if isCurrentOutputModeRequest(owner) { restoreDefaultOutputMode(previous, botUserID: botUserID) }
      throw error
    }
  }

  /// What picking `mode` in a thread saves: nothing for the agent's default, so
  /// the thread goes on following it. While the default isn't loaded, the pick.
  func outputModeOverride(picking mode: AgentThreadOutputMode, botUserID: Int64) -> AgentThreadOutputMode? {
    mode == storedDefaultOutputMode(botUserID: botUserID) ? nil : mode
  }

  /// Nil clears the thread's override back to the agent's default.
  func updateOutputModeOverride(_ mode: AgentThreadOutputMode?, peer: Peer, botUserID: Int64) async throws {
    let owner = try beginOutputModeRequest()
    let previous = outputModeOverride(peer: peer, botUserID: botUserID)
    setOutputModeOverride(mode, peer: peer, botUserID: botUserID)
    do {
      let response = try await callOutputModeRPC(
        method: .setAgentParticipation,
        input: .setAgentParticipation(.with {
          $0.peerID = peer.toInputPeer()
          $0.botUserID = botUserID
          // Unspecified clears the override back to the agent's default.
          $0.outputMode = mode?.protocolValue ?? .unspecified
        }),
        owner: owner
      )
      if case let .setAgentParticipation(result)? = response {
        apply(participation: result.participation)
      }
    } catch {
      if isCurrentOutputModeRequest(owner) { setOutputModeOverride(previous, peer: peer, botUserID: botUserID) }
      throw error
    }
  }

  private func apply(settings: InlineProtocol.AgentSettings, botUserID: Int64) {
    // Unspecified means Detailed.
    let mode = AgentThreadOutputMode(settings.defaultOutputMode) ?? .detailed
    if defaultOutputMode(botUserID: botUserID) != mode {
      setDefaultOutputMode(mode, botUserID: botUserID)
    }
  }
}
