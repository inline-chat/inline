import InlineProtocol

extension InlineProtocol.Method {
  /// Whether it changes nothing on the server, so asking twice is harmless. A
  /// method nobody thought about counts as one that does.
  var isReadOnly: Bool {
    switch self {
    case .getMe, .getPeerPhoto, .getChatHistory, .getSpaceMembers,
         .getChatParticipants, .getChats, .getUserSettings, .getUpdatesState,
         .getChat, .getUpdates, .searchMessages, .listBots, .revealBotToken,
         .getMessages, .getBotCommands, .getPeerBotCommands, .getBotPresence,
         .getSessions, .checkUsername, .getSpaceURLPreviewExclusions,
         .getUserGroups, .getSpaceSettings, .getThreadReferences,
         .getThreadSubthreads, .getPeerBots, .getMyBotCapabilities, .getGrid,
         .getGridHome, .getExternalProfilePhoto, .getChatTranscript,
         .searchExternalResources, .listConnectors, .searchUsers, .getUsers,
         .resolveURLPreview, .getBotAgent, .listBotAgents, .getConnectorConfig, .getSpace,
         .getUploadState, .getFilePart, .getCommonChats, .getBilling,
         .getAgentSession, .getAgentSessionStates, .getAgentRuntime, .getAgentParticipations,
         .getAgentSettings, .getAgentAccess, .listAgentGrants, .getBotSkills,
         .getBotConfigurationCatalog, .listGridTranscripts, .getSpaceInviteLink,
         .getContacts, .getUnreadActivity, .getSpaces, .searchMessagesGlobal:
      true
    default:
      false
    }
  }
  }