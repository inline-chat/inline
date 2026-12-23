import InlineKit
import InlineUI
import SwiftUI
import TextProcessing
import Translation
import UIKit

struct SettingsNavigationRow<Destination: View>: View {
  let title: LocalizedStringResource
  let systemImage: String
  let color: Color
  let destination: Destination

  var body: some View {
    NavigationLink {
      destination
    } label: {
      SettingsItem(icon: systemImage, iconColor: color, title: String(localized: title))
    }
  }
}

struct GeneralSettingsView: View {
  @AppStorage(InAppLinkPreferences.openLinksInAppKey)
  private var openLinksInApp = InAppLinkPreferences.defaultOpenLinksInApp
  @ObservedObject private var gestureSettings = INUserSettings.current.messageGestures
  @ObservedObject private var composeSettings = INUserSettings.current.compose
  @AppStorage(DeveloperMode.key) private var developerMode = false

  var body: some View {
    List {
      Section {
        SettingsItem(icon: "safari.fill", iconColor: .indigo, title: String(localized: "Open Links In App")) {
          Toggle("Open Links In App", isOn: $openLinksInApp)
            .labelsHidden()
        }
      } footer: {
        Text("When off, links open in your default browser or the matching app.")
      }

      Section {
        SettingsItem(icon: "link", iconColor: .blue, title: String(localized: "Shorten Supported Links")) {
          Toggle("Shorten Supported Links", isOn: $composeSettings.replacePastedLinksWithTitles)
            .labelsHidden()
        }
      } footer: {
        Text("Turn supported pasted links into compact text links. Use Undo or Backspace to restore the URL.")
      }

      if UIDevice.current.userInterfaceIdiom == .pad {
        Section {
          SettingsItem(icon: "keyboard", iconColor: .blue, title: String(localized: "Send with Return")) {
            Toggle("Send with Return", isOn: $composeSettings.sendWithReturnOnIPad)
              .labelsHidden()
          }
        } footer: {
          Text("When enabled, Return sends and Shift-Return adds a new line on an external keyboard. Applies only to this iPad.")
        }
      }

      Section {
        SettingsItem(icon: "arrow.triangle.2.circlepath", iconColor: .blue, title: String(localized: "Sync Message Gestures")) {
          Toggle("Sync Message Gestures", isOn: $gestureSettings.syncEnabled)
            .labelsHidden()
        }
        SettingsItem(icon: "hand.tap", iconColor: .blue, title: String(localized: "Double Tap")) {
          Picker("Double Tap", selection: $gestureSettings.doubleTapAction) {
            ForEach(MessageGestureAction.allCases) { action in
              Text(action.title).tag(action)
            }
          }
          .labelsHidden()
          .pickerStyle(.menu)
        }
        SettingsItem(icon: "hand.point.up.left", iconColor: .orange, title: String(localized: "Hold")) {
          Picker("Hold", selection: $gestureSettings.holdAction) {
            ForEach(MessageGestureAction.allCases.filter { $0 != .none }) { action in
              Text(action.title).tag(action)
            }
          }
          .labelsHidden()
          .pickerStyle(.menu)
        }
        SettingsItem(icon: "arrow.left.arrow.right", iconColor: .green, title: String(localized: "Swipe to Reply")) {
          Picker("Swipe to Reply", selection: $gestureSettings.swipeToReplyDirection) {
            ForEach(MessageSwipeToReplyDirection.allCases) { direction in
              Text(direction.title).tag(direction)
            }
          }
          .labelsHidden()
          .pickerStyle(.menu)
        }
      } header: {
        Text("Message Gestures")
      } footer: {
        Text("Sync double-tap, hold, and swipe direction across your devices. Turn off to customize this device. Turning it back on uses your synced choices.")
      }

      GridSettingsSection()

      Section("Language & Translation") {
        SettingsNavigationRow(
          title: "Translation",
          systemImage: "translate",
          color: .blue,
          destination: TranslationSettingsView()
        )
      }

      Section {
        SettingsItem(icon: "hammer.fill", iconColor: .gray, title: String(localized: "Developer Mode")) {
          Toggle("Developer Mode", isOn: $developerMode)
            .labelsHidden()
        }
      } header: {
        Text("Developer")
      } footer: {
        Text("Show the Debug page, plus chat and user IDs in the chat menu and Chat Info, for bots, integrations, and agents.")
      }
    }
    .listStyle(.insetGrouped)
    .navigationTitle("General")
    .navigationBarTitleDisplayMode(.inline)
  }
}

struct AppearanceSettingsView: View {
  @EnvironmentObject private var themeManager: ThemeManager

  @AppStorage(EmojiSkinTonePreferenceStore.key)
  private var preferredEmojiSkinToneRawValue = EmojiSkinTone.standard.rawValue

  @AppStorage(ExperimentalHomePreferenceKeys.unreadBadgeStyle)
  private var unreadBadgeStyleRawValue = ExperimentalHomeUnreadBadgeStyle.defaultValue.rawValue

  var body: some View {
    List {
      Section {
        NavigationLink {
          ThemeSelectionView()
        } label: {
          SettingsItem(icon: "paintpalette.fill", iconColor: .blue, title: String(localized: "Theme"))
        }
        NavigationLink {
          ChatBackgroundSettingsView()
        } label: {
          SettingsItem(icon: "photo.fill", iconColor: .teal, title: String(localized: "Chat Background")) {
            Text(themeManager.background.title)
              .foregroundStyle(.secondary)
          }
        }
      }

      Section("Chat List") {
        SettingsItem(icon: "circle.inset.filled", iconColor: .gray, title: String(localized: "Unread Badges")) {
          Picker("Unread Badges", selection: $unreadBadgeStyleRawValue) {
            ForEach(ExperimentalHomeUnreadBadgeStyle.allCases) { style in
              Label(style.title, systemImage: style.systemImage)
                .tag(style.rawValue)
            }
          }
          .labelsHidden()
          .pickerStyle(.menu)
        }
      }

      if #available(iOS 27.0, *) {
        ChatToolbarBackgroundModeSection()
      }

      Section("Emoji") {
        SettingsItem(icon: "hand.raised.fill", iconColor: .orange, title: String(localized: "Preferred Skin Tone")) {
          Picker("Preferred Skin Tone", selection: $preferredEmojiSkinToneRawValue) {
            ForEach(EmojiSkinTone.allCases) { tone in
              Text(tone.settingsLabel)
                .tag(tone.rawValue)
            }
          }
          .labelsHidden()
          .pickerStyle(.menu)
        }
      }
    }
    .listStyle(.insetGrouped)
    .navigationTitle("Appearance")
    .navigationBarTitleDisplayMode(.inline)
  }
}

@available(iOS 27.0, *)
private struct ChatToolbarBackgroundModeSection: View {
  @AppStorage(ChatToolbarBackgroundMode.key)
  private var mode = ChatToolbarBackgroundMode.initialValue

  var body: some View {
    Section {
      SettingsItem(
        icon: "rectangle.topthird.inset.filled",
        iconColor: .blue,
        title: String(localized: "Toolbar Background")
      ) {
        Picker("Toolbar Background", selection: $mode) {
          Text("Soft")
            .tag(ChatToolbarBackgroundMode.soft)
          Text("Hard")
            .tag(ChatToolbarBackgroundMode.hard)
        }
        .labelsHidden()
        .pickerStyle(.menu)
      }
    } header: {
      Text("Chat")
    } footer: {
      Text("Soft fades gradually into the chat. Hard uses a clearer, separated toolbar background.")
    }
  }
}

struct NotificationsSettingsView: View {
  @EnvironmentObject private var notificationSettings: NotificationSettingsManager

  var body: some View {
    List {
      Section("Notify Me For") {
        Picker("Notify Me For", selection: notificationMode) {
          Label("All", systemImage: "bell.fill")
            .tag(NotificationMode.all)
          Label("Any message to you", systemImage: "at")
            .tag(NotificationMode.mentions)
          Label("Only mentions", systemImage: "at.badge.minus")
            .tag(NotificationMode.onlyMentions)
          Label("None", systemImage: "bell.slash.fill")
            .tag(NotificationMode.none)
        }
        .pickerStyle(.inline)
        .labelsHidden()
      }

      Section {
        SettingsItem(icon: "face.smiling.inverse", iconColor: .orange, title: String(localized: "Reactions")) {
          Toggle("Reactions", isOn: $notificationSettings.reactions)
            .labelsHidden()
        }
      } footer: {
        Text("Notify when someone reacts to your message.")
      }

      Section("Sound") {
        SettingsItem(icon: "speaker.slash.fill", iconColor: .red, title: String(localized: "Disable Sounds")) {
          Toggle("Disable Sounds", isOn: $notificationSettings.silent)
            .labelsHidden()
        }
      }
    }
    .listStyle(.insetGrouped)
    .navigationTitle("Notifications")
    .navigationBarTitleDisplayMode(.inline)
    .task {
      await INUserSettings.current.refresh(reason: .settingsPresentation)
    }
  }

  private var notificationMode: Binding<NotificationMode> {
    Binding(
      get: {
        notificationSettings.mode == .importantOnly ? .mentions : notificationSettings.mode
      },
      set: { mode in
        notificationSettings.mode = mode
        notificationSettings.disableDmNotifications = mode == .onlyMentions
      }
    )
  }
}

struct PrivacySettingsView: View {
  @ObservedObject private var privacy = INUserSettings.current.privacy
  @AppStorage(KlipyPreferences.isOnKey) private var loadsFromKlipy = true

  var body: some View {
    List {
      Section {
        SettingsItem(
          icon: "globe",
          iconColor: .blue,
          title: String(localized: "Appear in Global Search")
        ) {
          Toggle("Appear in Global Search", isOn: $privacy.appearInGlobalSearch)
            .labelsHidden()
        }
      } footer: {
        Text("Allow other people to find you by username in global search.")
      }

      Section {
        NavigationLink {
          PrivacyRuleSettingsView(kind: .timeZone)
        } label: {
          SettingsItem(
            icon: "clock.fill",
            iconColor: .orange,
            title: String(localized: "Time Zone")
          ) {
            Text(privacy.effectiveTimeZoneRule.summary)
              .foregroundStyle(.secondary)
          }
        }

        NavigationLink {
          PrivacyRuleSettingsView(kind: .focusStatus)
        } label: {
          SettingsItem(
            icon: "moon.fill",
            iconColor: .indigo,
            title: String(localized: "Focus Status")
          ) {
            Text(privacy.effectiveFocusStatusRule.summary)
              .foregroundStyle(.secondary)
          }
        }
      } footer: {
        Text("Choose who can see your local time and when a Focus silences your notifications.")
      }

      Section {
        SettingsItem(
          icon: "waveform",
          iconColor: .purple,
          title: String(localized: "Transcribe Voice Messages")
        ) {
          Toggle("Transcribe Voice Messages", isOn: $privacy.transcribeVoiceMessages)
            .labelsHidden()
        }
      } footer: {
        Text("Voice messages you send are transcribed by an AI service so people can read them. Turn this off to keep your recordings from being sent for transcription.")
      }

      if KlipyPreferences.isOffered() {
        Section {
          SettingsItem(icon: "photo.stack", iconColor: .pink, title: String(localized: "Load GIFs from KLIPY")) {
            Toggle("Load GIFs from KLIPY", isOn: Binding(get: { loadsFromKlipy }, set: { KlipyPreferences.setOn($0) }))
              .labelsHidden()
          }
        } footer: {
          Text("Search KLIPY and play its GIFs in chats on this device. KLIPY sees this device’s IP address, the words you search for, and the GIFs you load and send. When this is off, you choose for each GIF.")
        }
      }
    }
    .listStyle(.insetGrouped)
    .navigationTitle("Privacy")
    .navigationBarTitleDisplayMode(.inline)
  }
}

/// Which privacy rule a settings page edits, with its wording.
enum PrivacyRuleKind {
  case timeZone
  case focusStatus

  var title: String {
    switch self {
      case .timeZone: String(localized: "Time Zone")
      case .focusStatus: String(localized: "Focus Status")
    }
  }

  var pickerTitle: String {
    switch self {
      case .timeZone: String(localized: "Who Can See My Local Time")
      case .focusStatus: String(localized: "Who Can See My Focus Status")
    }
  }

  /// Footer under the exceptions row. Whole sentences per kind, so translations don't splice phrases.
  func exceptionsHint(audienceIsEveryone: Bool) -> String {
    switch (self, audienceIsEveryone) {
      case (.timeZone, true): String(localized: "Add people who shouldn’t see your local time.")
      case (.timeZone, false): String(localized: "Add people who can see your local time.")
      case (.focusStatus, true): String(localized: "Add people who shouldn’t see when your notifications are silenced.")
      case (.focusStatus, false): String(localized: "Add people who can see when your notifications are silenced.")
    }
  }

  /// Footer in the exceptions editor.
  func exceptionsEditorFooter(audienceIsEveryone: Bool) -> String {
    switch (self, audienceIsEveryone) {
      case (.timeZone, true): String(localized: "These people won’t see your local time.")
      case (.timeZone, false): String(localized: "Only these people will see your local time.")
      case (.focusStatus, true): String(localized: "These people won’t see when your notifications are silenced.")
      case (.focusStatus, false): String(localized: "Only these people will see when your notifications are silenced.")
    }
  }
}

struct PrivacyRuleSettingsView: View {
  let kind: PrivacyRuleKind
  @ObservedObject private var privacy = INUserSettings.current.privacy
  @ObservedObject private var focusReporter = FocusStatusReporter.shared
  @State private var isEditingExceptions = false

  init(kind: PrivacyRuleKind) {
    self.kind = kind
  }

  var body: some View {
    let rule = currentRule
    List {
      if kind == .timeZone, privacy.supportsManualTimeZone {
        timeZoneChoiceSection
      }

      Section {
        Picker(kind.pickerTitle, selection: audience) {
          Text("Everyone").tag(PrivacyRuleValue.Audience.everyone)
          Text("Nobody").tag(PrivacyRuleValue.Audience.nobody)
        }
        .pickerStyle(.inline)
      } header: {
        Text(kind.pickerTitle)
      } footer: {
        if kind == .focusStatus {
          Text("Shows “Notifications silenced” in direct messages when a Focus is on. Apple shares only whether a Focus is on, not which one.")
        }
      }

      Section {
        Button {
          isEditingExceptions = true
        } label: {
          HStack {
            Text(rule.exceptionsTitle)
              .foregroundStyle(.primary)
            Spacer()
            Text(exceptionsCount(rule))
              .foregroundStyle(.secondary)
            Image(systemName: "chevron.right")
              .font(.footnote.weight(.semibold))
              .foregroundStyle(.tertiary)
          }
        }
      } header: {
        Text("Exceptions")
      } footer: {
        Text(kind.exceptionsHint(audienceIsEveryone: rule.audience == .everyone))
      }

      if kind == .focusStatus, privacy.sharesFocusStatus {
        focusAccessSection
      }
    }
    .listStyle(.insetGrouped)
    .navigationTitle(kind.title)
    .navigationBarTitleDisplayMode(.inline)
    .sheet(isPresented: $isEditingExceptions) {
      PrivacyPeopleEditor(
        title: rule.exceptionsTitle,
        footer: kind.exceptionsEditorFooter(audienceIsEveryone: rule.audience == .everyone),
        selectedIDs: rule.exceptions
      ) { ids in
        var updated = currentRule
        updated.exceptions = ids
        save(updated)
      }
    }
  }

  @ViewBuilder
  private var timeZoneChoiceSection: some View {
    Section {
      Toggle("Set Automatically", isOn: timeZoneAutomatic)
      if let manualTimeZone = privacy.manualTimeZone {
        NavigationLink {
          ManualTimeZonePickerPage(selection: manualTimeZone) { timeZone in
            privacy.setManualTimeZone(timeZone)
          }
        } label: {
          LabeledContent("Time Zone", value: manualTimeZone.pickerTitle)
        }
      }
    } footer: {
      Text("Use the time zone of your iPhone or Mac. Turn this off to pick one yourself.")
    }
  }

  /// Turning automatic off starts from the time zone this iPhone is in.
  private var timeZoneAutomatic: Binding<Bool> {
    Binding(
      get: { privacy.manualTimeZone == nil },
      set: { automatic in
        privacy.setManualTimeZone(automatic ? nil : TimeZone.autoupdatingCurrent)
      }
    )
  }

  /// Apple's own permission, needed before this iPhone can read Focus at all.
  @ViewBuilder
  private var focusAccessSection: some View {
    switch focusReporter.authorization {
      case .authorized:
        EmptyView()
      case .notDetermined:
        Section {
          Button("Allow Focus Access") {
            Task { await focusReporter.requestAuthorization() }
          }
        } footer: {
          Text("Inline needs permission to read whether a Focus is on.")
        }
      default:
        Section {
          Button("Open Settings") {
            if let url = URL(string: UIApplication.openSettingsURLString) {
              UIApplication.shared.open(url)
            }
          }
        } footer: {
          Text("Turn on Focus for Inline in Settings to share it from this iPhone.")
        }
    }
  }

  private var currentRule: PrivacyRuleValue {
    switch kind {
      case .timeZone: privacy.effectiveTimeZoneRule
      case .focusStatus: privacy.effectiveFocusStatusRule
    }
  }

  private func save(_ rule: PrivacyRuleValue) {
    switch kind {
      case .timeZone: privacy.setTimeZoneRule(rule)
      case .focusStatus: privacy.setFocusStatusRule(rule)
    }
  }

  private var audience: Binding<PrivacyRuleValue.Audience> {
    Binding(
      get: { currentRule.audience },
      set: { audience in
        var rule = currentRule
        rule.audience = audience
        save(rule)
      }
    )
  }

  private func exceptionsCount(_ rule: PrivacyRuleValue) -> String {
    let count = rule.exceptions.count
    return count == 0 ? String(localized: "Add") : String(localized: "\(count) people")
  }
}

private struct ManualTimeZonePickerPage: View {
  @Environment(\.dismiss) private var dismiss
  let selection: TimeZone
  let onSelect: (TimeZone) -> Void

  var body: some View {
    TimeZonePickerList(selection: selection) { timeZone in
      onSelect(timeZone)
      dismiss()
    }
    .listStyle(.plain)
    .navigationTitle("Time Zone")
    .navigationBarTitleDisplayMode(.inline)
  }
}

struct ClearCacheSettingsSection: View {
  @State private var isClearing = false
  @State private var showClearCacheAlert = false
  @State private var clearCacheError: Error?
  @State private var showClearCacheError = false

  var body: some View {
    Section("Storage") {
      Button {
        showClearCacheAlert = true
      } label: {
        SettingsItem(icon: "eraser.fill", iconColor: .indigo, title: String(localized: "Clear Cache")) {
          if isClearing {
            ProgressView()
          }
        }
      }
      .disabled(isClearing)
    }
    .alert("Clear Cache", isPresented: $showClearCacheAlert) {
      Button("Cancel", role: .cancel) {}
      Button("Clear", role: .destructive, action: clearCache)
    } message: {
      Text("Removes downloaded photos, videos, voice messages, and files from this device. Chats and messages stay available.")
    }
    .alert("Error Clearing Cache", isPresented: $showClearCacheError) {
      Button("OK", role: .cancel) {}
    } message: {
      Text(clearCacheError?.localizedDescription ?? String(localized: "An unknown error occurred"))
    }
  }

  private func clearCache() {
    isClearing = true
    Task {
      do {
        try await FileCache.shared.clearCache()
        await ImagePrefetcher.shared.clearCache()
        isClearing = false
        ToastManager.shared.showToast(
          String(localized: "Downloads cleared"),
          description: String(localized: "Chats and messages were not removed."),
          type: .success,
          systemImage: "checkmark.circle.fill"
        )
      } catch {
        clearCacheError = error
        showClearCacheError = true
        isClearing = false
      }
    }
  }
}
