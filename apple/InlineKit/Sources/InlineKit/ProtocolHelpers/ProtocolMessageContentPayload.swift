import Foundation
import GRDB
import InlineProtocol
import Logger

extension Client_MessageContentPayload: Codable {
  private enum CodingKeys: String, CodingKey {
    case voice
    case actions
    case replies
    case serviceMessage
    case subthread
    case countsAsUnread
    case via
  }

  public init(from decoder: Decoder) throws {
    let container = try decoder.container(keyedBy: CodingKeys.self)
    let voice = try container.decodeIfPresent(Client_MessageVoiceContent.self, forKey: .voice)
    let actions = try container.decodeIfPresent(MessageActions.self, forKey: .actions)
    let replies = try container.decodeIfPresent(MessageReplies.self, forKey: .replies)
    let serviceMessage = try container.decodeIfPresent(MessageService.self, forKey: .serviceMessage)
    let subthread = try container.decodeIfPresent(MessageSubthread.self, forKey: .subthread)
    let countsAsUnread = try container.decodeIfPresent(Bool.self, forKey: .countsAsUnread)
    let via = try container.decodeIfPresent(MessageVia.self, forKey: .via)

    self.init()
    if let voice {
      self.voice = voice
    }
    if let actions {
      self.actions = actions
    }
    if let replies {
      self.replies = replies
    }
    if let serviceMessage {
      self.serviceMessage = serviceMessage
    }
    if let subthread {
      self.subthread = subthread
    }
    if let countsAsUnread {
      self.countsAsUnread = countsAsUnread
    }
    if let via {
      self.via = via
    }
  }

  public func encode(to encoder: Encoder) throws {
    var container = encoder.container(keyedBy: CodingKeys.self)
    if hasVoice {
      try container.encode(voice, forKey: .voice)
    }
    if hasActions {
      try container.encode(actions, forKey: .actions)
    }
    if hasReplies {
      try container.encode(replies, forKey: .replies)
    }
    if hasServiceMessage {
      try container.encode(serviceMessage, forKey: .serviceMessage)
    }
    if hasSubthread {
      try container.encode(subthread, forKey: .subthread)
    }
    if hasCountsAsUnread {
      try container.encode(countsAsUnread, forKey: .countsAsUnread)
    }
    if hasVia {
      try container.encode(via, forKey: .via)
    }
  }
}

extension MessageVia: Codable {
  private enum CodingKeys: String, CodingKey {
    case app
    case botUserID
    case name
  }

  public init(from decoder: Decoder) throws {
    let container = try decoder.container(keyedBy: CodingKeys.self)
    self.init()
    if let app = try container.decodeIfPresent(String.self, forKey: .app) {
      self.app = app
    } else if let botUserID = try container.decodeIfPresent(Int64.self, forKey: .botUserID) {
      self.botUserID = botUserID
    }
    if let name = try container.decodeIfPresent(String.self, forKey: .name) {
      self.name = name
    }
  }

  public func encode(to encoder: Encoder) throws {
    var container = encoder.container(keyedBy: CodingKeys.self)
    switch source {
      case let .app(app): try container.encode(app, forKey: .app)
      case let .botUserID(botUserID): try container.encode(botUserID, forKey: .botUserID)
      case nil: break
    }
    if hasName {
      try container.encode(name, forKey: .name)
    }
  }
}

extension MessageService: Codable {
  private enum CodingKeys: String, CodingKey {
    case event
    case threadBacklink
    case pinnedMessage
    case gridTranscript
    case autoDelete
  }

  private enum Event: String, Codable {
    case threadBacklink
    case pinnedMessage
    case gridTranscript
    case autoDelete
  }

  public init(from decoder: Decoder) throws {
    let container = try decoder.container(keyedBy: CodingKeys.self)

    self.init()
    guard let event = try? container.decode(Event.self, forKey: .event) else {
      return
    }

    switch event {
      case .threadBacklink:
        if let backlink = try container.decodeIfPresent(MessageServiceThreadBacklink.self, forKey: .threadBacklink) {
          threadBacklink = backlink
        } else {
          threadBacklink = MessageServiceThreadBacklink()
        }
      case .pinnedMessage:
        if let message = try container.decodeIfPresent(MessageServicePinnedMessage.self, forKey: .pinnedMessage) {
          pinnedMessage = message
        }
      case .gridTranscript:
        if let transcript = try container.decodeIfPresent(MessageServiceGridTranscript.self, forKey: .gridTranscript) {
          gridTranscript = transcript
        }
      case .autoDelete:
        autoDelete = .with { $0.period = (try? container.decode(Int32.self, forKey: .autoDelete)) ?? 0 }
    }
  }

  public func encode(to encoder: Encoder) throws {
    var container = encoder.container(keyedBy: CodingKeys.self)
    switch event {
      case .threadBacklink:
        try container.encode(Event.threadBacklink, forKey: .event)
        try container.encode(threadBacklink, forKey: .threadBacklink)
      case .pinnedMessage:
        try container.encode(Event.pinnedMessage, forKey: .event)
        try container.encode(pinnedMessage, forKey: .pinnedMessage)
      case .gridTranscript:
        try container.encode(Event.gridTranscript, forKey: .event)
        try container.encode(gridTranscript, forKey: .gridTranscript)
      case .autoDelete:
        try container.encode(Event.autoDelete, forKey: .event)
        try container.encode(autoDelete.period, forKey: .autoDelete)
      case nil:
        break
    }
  }
}

extension MessageServiceGridTranscript: Codable {
  private enum CodingKeys: String, CodingKey { case runID, segmentID, speakerUserID, kind }

  public init(from decoder: Decoder) throws {
    let container = try decoder.container(keyedBy: CodingKeys.self)
    self.init()
    runID = try container.decodeIfPresent(String.self, forKey: .runID) ?? ""
    segmentID = try container.decodeIfPresent(String.self, forKey: .segmentID) ?? ""
    if let speakerUserID = try container.decodeIfPresent(Int64.self, forKey: .speakerUserID) {
      self.speakerUserID = speakerUserID
    }
    let rawKind = try container.decodeIfPresent(Int.self, forKey: .kind) ?? 0
    kind = GridTranscriptMessageKind(rawValue: rawKind) ?? .UNRECOGNIZED(rawKind)
  }

  public func encode(to encoder: Encoder) throws {
    var container = encoder.container(keyedBy: CodingKeys.self)
    try container.encode(runID, forKey: .runID)
    try container.encode(segmentID, forKey: .segmentID)
    if hasSpeakerUserID {
      try container.encode(speakerUserID, forKey: .speakerUserID)
    }
    try container.encode(kind.rawValue, forKey: .kind)
  }
}

extension MessageServiceThreadBacklink: Codable {
  private enum CodingKeys: String, CodingKey {
    case sourceChatID
    case sourceTitle
  }

  public init(from decoder: Decoder) throws {
    let container = try decoder.container(keyedBy: CodingKeys.self)

    self.init()
    if let sourceChatID = try container.decodeIfPresent(Int64.self, forKey: .sourceChatID) {
      self.sourceChatID = sourceChatID
    }
    if let sourceTitle = try container.decodeIfPresent(String.self, forKey: .sourceTitle) {
      self.sourceTitle = sourceTitle
    }
  }

  public func encode(to encoder: Encoder) throws {
    var container = encoder.container(keyedBy: CodingKeys.self)
    if hasSourceChatID {
      try container.encode(sourceChatID, forKey: .sourceChatID)
    }
    if hasSourceTitle {
      try container.encode(sourceTitle, forKey: .sourceTitle)
    }
  }
}

extension MessageServicePinnedMessage: Codable {
  private enum CodingKeys: String, CodingKey {
    case messageID
  }

  public init(from decoder: Decoder) throws {
    let container = try decoder.container(keyedBy: CodingKeys.self)

    self.init()
    if let messageID = try container.decodeIfPresent(Int64.self, forKey: .messageID) {
      self.messageID = messageID
    }
  }

  public func encode(to encoder: Encoder) throws {
    var container = encoder.container(keyedBy: CodingKeys.self)
    if hasMessageID {
      try container.encode(messageID, forKey: .messageID)
    }
  }
}

extension MessageReplies: Codable {
  private enum CodingKeys: String, CodingKey {
    case chatID
    case replyCount
    case hasUnread_p
    case recentReplierUserIds
  }

  public init(from decoder: Decoder) throws {
    let container = try decoder.container(keyedBy: CodingKeys.self)

    self.init()
    chatID = try container.decodeIfPresent(Int64.self, forKey: .chatID) ?? 0
    replyCount = try container.decodeIfPresent(Int32.self, forKey: .replyCount) ?? 0
    hasUnread_p = try container.decodeIfPresent(Bool.self, forKey: .hasUnread_p) ?? false
    recentReplierUserIds = try container.decodeIfPresent([Int64].self, forKey: .recentReplierUserIds) ?? []
  }

  public func encode(to encoder: Encoder) throws {
    var container = encoder.container(keyedBy: CodingKeys.self)
    try container.encode(chatID, forKey: .chatID)
    try container.encode(replyCount, forKey: .replyCount)
    try container.encode(hasUnread_p, forKey: .hasUnread_p)
    try container.encode(recentReplierUserIds, forKey: .recentReplierUserIds)
  }
}

extension MessageSubthread: Codable {
  private enum CodingKeys: String, CodingKey {
    case chatID
    case kind
    case title
    case messageCount
    case hasUnread_p
    case recentAuthorUserIds
  }

  public init(from decoder: Decoder) throws {
    let container = try decoder.container(keyedBy: CodingKeys.self)

    self.init()
    chatID = try container.decodeIfPresent(Int64.self, forKey: .chatID) ?? 0
    kind = try Kind(rawValue: container.decodeIfPresent(Int.self, forKey: .kind) ?? 0) ?? .unspecified
    if let title = try container.decodeIfPresent(String.self, forKey: .title) {
      self.title = title
    }
    messageCount = try container.decodeIfPresent(Int32.self, forKey: .messageCount) ?? 0
    hasUnread_p = try container.decodeIfPresent(Bool.self, forKey: .hasUnread_p) ?? false
    recentAuthorUserIds = try container.decodeIfPresent([Int64].self, forKey: .recentAuthorUserIds) ?? []
  }

  public func encode(to encoder: Encoder) throws {
    var container = encoder.container(keyedBy: CodingKeys.self)
    try container.encode(chatID, forKey: .chatID)
    try container.encode(kind.rawValue, forKey: .kind)
    if hasTitle {
      try container.encode(title, forKey: .title)
    }
    try container.encode(messageCount, forKey: .messageCount)
    try container.encode(hasUnread_p, forKey: .hasUnread_p)
    try container.encode(recentAuthorUserIds, forKey: .recentAuthorUserIds)
  }
}

extension Client_MessageVoiceContent: Codable {
  private enum CodingKeys: String, CodingKey {
    case voiceID
    case duration
    case waveform
    case mimeType
    case cdnURL
    case localRelativePath
    case size
    case transcription
  }

  public init(from decoder: Decoder) throws {
    let container = try decoder.container(keyedBy: CodingKeys.self)

    self.init()
    voiceID = try container.decode(Int64.self, forKey: .voiceID)
    duration = try container.decode(Int32.self, forKey: .duration)
    waveform = try container.decode(Data.self, forKey: .waveform)
    mimeType = try container.decode(String.self, forKey: .mimeType)
    cdnURL = try container.decode(String.self, forKey: .cdnURL)
    localRelativePath = try container.decode(String.self, forKey: .localRelativePath)
    size = try container.decode(Int64.self, forKey: .size)
    transcription = try container.decode(String.self, forKey: .transcription)
  }

  public func encode(to encoder: Encoder) throws {
    var container = encoder.container(keyedBy: CodingKeys.self)
    try container.encode(voiceID, forKey: .voiceID)
    try container.encode(duration, forKey: .duration)
    try container.encode(waveform, forKey: .waveform)
    try container.encode(mimeType, forKey: .mimeType)
    try container.encode(cdnURL, forKey: .cdnURL)
    try container.encode(localRelativePath, forKey: .localRelativePath)
    try container.encode(size, forKey: .size)
    try container.encode(transcription, forKey: .transcription)
  }
}

extension Client_MessageContentPayload: DatabaseValueConvertible {
  public var databaseValue: DatabaseValue {
    do {
      let data = try serializedData()
      return data.databaseValue
    } catch {
      Log.shared.error("Failed to serialize MessageContentPayload to database", error: error)
      return DatabaseValue.null
    }
  }

  public static func fromDatabaseValue(_ dbValue: DatabaseValue) -> Client_MessageContentPayload? {
    guard let data = Data.fromDatabaseValue(dbValue) else {
      return nil
    }

    do {
      return try Client_MessageContentPayload(serializedBytes: data)
    } catch {
      Log.shared.error("Failed to deserialize MessageContentPayload from database", error: error)
      return nil
    }
  }
}
