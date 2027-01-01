import Foundation
import InlineProtocol

/// Every account setting that syncs through the server, as plain values.
struct UserSettingsValues: Codable, Equatable, Sendable {
  var mode: NotificationMode = .all
  var silent = false
  var reactions = false
  var quietUntil: Date?
  /// Nil until the user sets quiet hours.
  var quietHours: QuietHours?
  var shareTimeZone = true
  var appearInGlobalSearch = true
  /// Nil until a server sends one; see `PrivacySettingsManager`.
  var timeZoneRule: PrivacyRuleValue?
  var focusStatusRule: PrivacyRuleValue?
  var transcribeVoiceMessages: Bool?
  var manualTimeZone: String?
  var replacePastedLinksWithTitles = false
  /// Nil until the account has shared gestures.
  var messageGestures: MessageGestureValues?

  static let defaults = UserSettingsValues()

  init() {}

  /// A complete server value. Sections the message lacks take their defaults.
  init(_ settings: InlineProtocol.UserSettings) {
    self.init()
    merge(settings)
  }

  /// Takes the sections the message carries and keeps the rest.
  mutating func merge(_ settings: InlineProtocol.UserSettings) {
    if settings.hasNotificationSettings {
      let notification = settings.notificationSettings
      mode = NotificationSettingsCompat.mode(
        from: notification.mode,
        disableDmNotifications: notification.disableDmNotifications
      )
      silent = notification.silent
      reactions = notification.reactions
      quietUntil = notification.hasQuietUntil && notification.quietUntil > 0
        ? Date(timeIntervalSince1970: TimeInterval(notification.quietUntil))
        : nil
      quietHours = notification.hasQuietHours ? QuietHours(notification.quietHours) : nil
    }
    if settings.hasPrivacySettings {
      let privacy = settings.privacySettings
      shareTimeZone = privacy.hasShareTimeZone ? privacy.shareTimeZone : true
      appearInGlobalSearch = privacy.hasAppearInGlobalSearch ? privacy.appearInGlobalSearch : true
      timeZoneRule = privacy.hasTimeZone ? PrivacyRuleValue(from: privacy.timeZone) : nil
      focusStatusRule = privacy.hasFocusStatus ? PrivacyRuleValue(from: privacy.focusStatus) : nil
      transcribeVoiceMessages = privacy.hasTranscribeVoiceMessages ? privacy.transcribeVoiceMessages : nil
      manualTimeZone = privacy.hasManualTimeZone ? privacy.manualTimeZone : nil
    }
    if settings.hasComposeSettings {
      let compose = settings.composeSettings
      replacePastedLinksWithTitles = compose.hasReplacePastedLinksWithTitles
        ? compose.replacePastedLinksWithTitles
        : false
    }
    if settings.hasMessageGestureSettings {
      messageGestures = MessageGestureValues(settings.messageGestureSettings)
    }
  }

  /// Only the given fields, for a save that must not overwrite edits made on other devices.
  func protocolPatch(for fields: Set<UserSettingsField>) -> InlineProtocol.UserSettings {
    .with { settings in
      if !fields.isDisjoint(with: UserSettingsField.notificationFields) {
        settings.notificationSettings = .with {
          // Servers before field patching reset mode and sound when they are absent.
          $0.mode = NotificationSettingsCompat.protocolMode(from: mode)
          $0.silent = silent
          $0.disableDmNotifications = mode == .onlyMentions
          if fields.contains(.reactions) { $0.reactions = reactions }
          // Zero clears it; absent would leave it unchanged.
          if fields.contains(.quietUntil) { $0.quietUntil = Int64(quietUntil?.timeIntervalSince1970 ?? 0) }
          if fields.contains(.quietHours), let quietHours { $0.quietHours = quietHours.toProtocol() }
        }
      }
      if !fields.isDisjoint(with: UserSettingsField.privacyFields) {
        settings.privacySettings = .with {
          if fields.contains(.shareTimeZone) { $0.shareTimeZone = shareTimeZone }
          if fields.contains(.appearInGlobalSearch) { $0.appearInGlobalSearch = appearInGlobalSearch }
          if fields.contains(.timeZoneRule), let timeZoneRule { $0.timeZone = timeZoneRule.toProtocol() }
          if fields.contains(.focusStatusRule), let focusStatusRule { $0.focusStatus = focusStatusRule.toProtocol() }
          if fields.contains(.transcribeVoiceMessages), let transcribeVoiceMessages {
            $0.transcribeVoiceMessages = transcribeVoiceMessages
          }
          if fields.contains(.manualTimeZone), let manualTimeZone { $0.manualTimeZone = manualTimeZone }
        }
      }
      if fields.contains(.replacePastedLinksWithTitles) {
        settings.composeSettings = .with { $0.replacePastedLinksWithTitles = replacePastedLinksWithTitles }
      }
      if fields.contains(.messageGestures), let messageGestures {
        settings.messageGestureSettings = messageGestures.toProtocol()
      }
    }
  }

  // MARK: - Codable

  private enum CodingKeys: String, CodingKey {
    case mode, silent, reactions, shareTimeZone, appearInGlobalSearch, timeZoneRule, focusStatusRule
    case transcribeVoiceMessages, manualTimeZone, replacePastedLinksWithTitles, messageGestures
    case quietUntil, quietHours
  }

  init(from decoder: Decoder) throws {
    let container = try decoder.container(keyedBy: CodingKeys.self)
    let defaults = UserSettingsValues.defaults
    let storedMode = (try? container.decodeIfPresent(NotificationMode.self, forKey: .mode)) ?? defaults.mode
    mode = NotificationSettingsCompat.mode(from: storedMode, disableDmNotifications: false)
    silent = try container.decodeIfPresent(Bool.self, forKey: .silent) ?? defaults.silent
    reactions = try container.decodeIfPresent(Bool.self, forKey: .reactions) ?? defaults.reactions
    shareTimeZone = try container.decodeIfPresent(Bool.self, forKey: .shareTimeZone) ?? defaults.shareTimeZone
    appearInGlobalSearch = try container.decodeIfPresent(Bool.self, forKey: .appearInGlobalSearch)
      ?? defaults.appearInGlobalSearch
    timeZoneRule = try container.decodeIfPresent(PrivacyRuleValue.self, forKey: .timeZoneRule)
    focusStatusRule = try container.decodeIfPresent(PrivacyRuleValue.self, forKey: .focusStatusRule)
    transcribeVoiceMessages = try container.decodeIfPresent(Bool.self, forKey: .transcribeVoiceMessages)
    manualTimeZone = try container.decodeIfPresent(String.self, forKey: .manualTimeZone)
    replacePastedLinksWithTitles = try container.decodeIfPresent(Bool.self, forKey: .replacePastedLinksWithTitles)
      ?? defaults.replacePastedLinksWithTitles
    quietUntil = try container.decodeIfPresent(Date.self, forKey: .quietUntil)
    quietHours = try container.decodeIfPresent(QuietHours.self, forKey: .quietHours)
    messageGestures = try? container.decodeIfPresent(MessageGestureValues.self, forKey: .messageGestures)
  }
}

/// One synced setting. Local edits are tracked per field so a save sends only what changed.
enum UserSettingsField: String, Codable, CaseIterable, Sendable {
  case mode
  case silent
  case reactions
  case quietUntil
  case quietHours
  case shareTimeZone
  case appearInGlobalSearch
  case timeZoneRule
  case focusStatusRule
  case transcribeVoiceMessages
  case manualTimeZone
  case replacePastedLinksWithTitles
  case messageGestures

  static let notificationFields: Set<UserSettingsField> = [.mode, .silent, .reactions, .quietUntil, .quietHours]
  static let privacyFields: Set<UserSettingsField> = [
    .shareTimeZone, .appearInGlobalSearch, .timeZoneRule, .focusStatusRule, .transcribeVoiceMessages, .manualTimeZone,
  ]

  func copy(from source: UserSettingsValues, to target: inout UserSettingsValues) {
    switch self {
      case .mode: target.mode = source.mode
      case .silent: target.silent = source.silent
      case .reactions: target.reactions = source.reactions
      case .quietUntil: target.quietUntil = source.quietUntil
      case .quietHours: target.quietHours = source.quietHours
      case .shareTimeZone: target.shareTimeZone = source.shareTimeZone
      case .appearInGlobalSearch: target.appearInGlobalSearch = source.appearInGlobalSearch
      case .timeZoneRule: target.timeZoneRule = source.timeZoneRule
      case .focusStatusRule: target.focusStatusRule = source.focusStatusRule
      case .transcribeVoiceMessages: target.transcribeVoiceMessages = source.transcribeVoiceMessages
      case .manualTimeZone: target.manualTimeZone = source.manualTimeZone
      case .replacePastedLinksWithTitles: target.replacePastedLinksWithTitles = source.replacePastedLinksWithTitles
      case .messageGestures: target.messageGestures = source.messageGestures
    }
  }

  func differs(_ lhs: UserSettingsValues, _ rhs: UserSettingsValues) -> Bool {
    var copy = lhs
    self.copy(from: rhs, to: &copy)
    return copy != lhs
  }

  static func changed(from old: UserSettingsValues, to new: UserSettingsValues) -> Set<UserSettingsField> {
    Set(allCases.filter { $0.differs(old, new) })
  }
}

/// Local edits the server has not confirmed yet.
struct PendingUserSettings: Codable, Equatable, Sendable {
  var fields: Set<UserSettingsField>
  /// The edited values; only `fields` are meaningful.
  var values: UserSettingsValues

  private enum CodingKeys: String, CodingKey { case fields, values }

  init(fields: Set<UserSettingsField>, values: UserSettingsValues) {
    self.fields = fields
    self.values = values
  }

  init(from decoder: Decoder) throws {
    let container = try decoder.container(keyedBy: CodingKeys.self)
    // Fields a later version added are dropped instead of losing every edit.
    let names = try container.decode([String].self, forKey: .fields)
    fields = Set(names.compactMap(UserSettingsField.init(rawValue:)))
    values = try container.decode(UserSettingsValues.self, forKey: .values)
  }

  func encode(to encoder: Encoder) throws {
    var container = encoder.container(keyedBy: CodingKeys.self)
    try container.encode(fields.map(\.rawValue).sorted(), forKey: .fields)
    try container.encode(values, forKey: .values)
  }
}

/// What one account keeps on this device: the last server value and unconfirmed edits.
struct StoredUserSettings: Codable, Equatable, Sendable {
  var server: UserSettingsValues
  var pending: PendingUserSettings?

  /// The server value with local edits on top: what the settings screens show.
  var effective: UserSettingsValues {
    guard let pending else { return server }
    var values = server
    for field in pending.fields {
      field.copy(from: pending.values, to: &values)
    }
    return values
  }

  /// Records edits made on top of `effective`.
  mutating func recordEdit(_ edited: UserSettingsValues) -> Set<UserSettingsField> {
    let changed = UserSettingsField.changed(from: effective, to: edited)
    guard !changed.isEmpty else { return [] }
    pending = PendingUserSettings(fields: (pending?.fields ?? []).union(changed), values: edited)
    return changed
  }

  /// The server stored `sent` for `fields`. Edits made since then stay pending.
  mutating func acknowledgeSave(fields: Set<UserSettingsField>, sent: UserSettingsValues) {
    for field in fields {
      field.copy(from: sent, to: &server)
    }
    guard var pending else { return }
    pending.fields = pending.fields.filter { field in
      !fields.contains(field) || field.differs(sent, pending.values)
    }
    self.pending = pending.fields.isEmpty ? nil : pending
  }
}

// MARK: - Managers

extension UserSettingsValues {
  @MainActor
  init(
    notification: NotificationSettingsManager,
    privacy: PrivacySettingsManager,
    compose: ComposeSettingsManager,
    gestures: MessageGestureSettingsManager
  ) {
    // The screens set the mode directly; the DM flag only mirrors it.
    mode = notification.mode == .importantOnly ? .mentions : notification.mode
    silent = notification.silent
    reactions = notification.reactions
    quietUntil = notification.quietUntil
    quietHours = notification.quietHours
    shareTimeZone = privacy.shareTimeZone
    appearInGlobalSearch = privacy.appearInGlobalSearch
    timeZoneRule = privacy.timeZoneRule
    focusStatusRule = privacy.focusStatusRule
    transcribeVoiceMessages = privacy.transcribeVoiceMessagesValue
    manualTimeZone = privacy.manualTimeZoneValue
    replacePastedLinksWithTitles = compose.replacePastedLinksWithTitles
    messageGestures = gestures.accountValues
  }

  /// Writes only values that differ, so unchanged settings publish nothing.
  @MainActor
  func apply(
    notification: NotificationSettingsManager,
    privacy: PrivacySettingsManager,
    compose: ComposeSettingsManager,
    gestures: MessageGestureSettingsManager
  ) {
    if notification.mode != mode { notification.mode = mode }
    if notification.silent != silent { notification.silent = silent }
    let disableDm = mode == .onlyMentions
    if notification.disableDmNotifications != disableDm { notification.disableDmNotifications = disableDm }
    if notification.reactions != reactions { notification.reactions = reactions }
    if notification.quietUntil != quietUntil { notification.quietUntil = quietUntil }
    if notification.quietHours != quietHours { notification.quietHours = quietHours }

    if privacy.shareTimeZone != shareTimeZone { privacy.shareTimeZone = shareTimeZone }
    if privacy.appearInGlobalSearch != appearInGlobalSearch { privacy.appearInGlobalSearch = appearInGlobalSearch }
    privacy.replaceTimeZoneRule(timeZoneRule)
    privacy.replaceFocusStatusRule(focusStatusRule)
    privacy.replaceTranscribeVoiceMessages(transcribeVoiceMessages)
    privacy.replaceManualTimeZone(manualTimeZone)

    if compose.replacePastedLinksWithTitles != replacePastedLinksWithTitles {
      compose.replacePastedLinksWithTitles = replacePastedLinksWithTitles
    }

    if gestures.accountValues != messageGestures { gestures.accountValues = messageGestures }
  }
}
