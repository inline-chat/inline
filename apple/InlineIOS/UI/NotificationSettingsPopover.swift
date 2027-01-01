import InlineKit
import SwiftUI

/// A button that opens the notification settings popover for iOS.
struct NotificationSettingsButton: View {
  @ObservedObject private var notificationSettings: NotificationSettingsManager
  @ObservedObject private var quiet = QuietMonitor.shared

  private let iconColor: Color
  private let iconFont: Font?
  @State private var presented = false

  init(
    notificationSettings: NotificationSettingsManager,
    iconColor: Color = .primary,
    iconFont: Font? = nil
  ) {
    _notificationSettings = ObservedObject(wrappedValue: notificationSettings)
    self.iconColor = iconColor
    self.iconFont = iconFont
  }

  var body: some View {
    button
      .accessibilityLabel("Notifications")
      .accessibilityValue(accessibilityValue)
      .popover(isPresented: $presented) {
        NotificationSettingsPopoverContent(
          notificationSettings: notificationSettings,
          onSelection: close
        )
        .frame(idealWidth: 360, idealHeight: 600)
        .presentationCompactAdaptation(.popover)
      }
  }

  @ViewBuilder
  private var button: some View {
    Button {
      presented.toggle()
    } label: {
      Group {
        if let iconFont {
          Image(systemName: notificationIcon)
            .font(iconFont)
        } else {
          Image(systemName: notificationIcon)
        }
      }
      .foregroundStyle(iconColor)
      .contentShape(Rectangle())
      .transition(.asymmetric(
        insertion: .scale.combined(with: .opacity),
        removal: .scale.combined(with: .opacity)
      ))
      .animation(.easeOut(duration: 0.2), value: notificationIcon)
    }
  }

  /// There is no pill on the phone, so the bell itself says that it is quiet.
  var notificationIcon: String {
    switch quiet.state.reason {
    case .zen: "apple.meditate"
    case .night: "moon.fill"
    case nil: notificationSettings.mode.systemImage
    }
  }

  private var accessibilityValue: Text {
    switch quiet.state.reason {
    case .zen: Text("Zen")
    case .night: Text("Quiet at night")
    case nil: Text(notificationSettings.mode.valueTitle)
    }
  }

  private func close() {
    DispatchQueue.main.asyncAfter(deadline: .now() + 0.25) {
      // Delay closing to allow animations to finish
      presented = false
    }
  }
}

extension NotificationMode {
  var systemImage: String {
    switch self {
    case .all: "bell"
    case .none: "bell.slash"
    case .mentions, .importantOnly, .onlyMentions: "at"
    }
  }

  var valueTitle: LocalizedStringResource {
    switch self {
    case .all:
      "All"
    case .mentions, .importantOnly:
      "Any message to you"
    case .onlyMentions:
      "Only mentions"
    case .none:
      "None"
    }
  }
}

struct NotificationSettingsPopoverContent: View {
  let notificationSettings: NotificationSettingsManager
  let onSelection: () -> Void

  var body: some View {
    NavigationStack {
      NotificationSettingsList(
        notificationSettings: notificationSettings,
        onSelection: onSelection
      )
        .navigationTitle("Notifications")
        .navigationBarTitleDisplayMode(.inline)
    }
    .task {
      await INUserSettings.current.refresh(reason: .notificationPresentation)
    }
  }
}

private struct NotificationSettingsList: View {
  @ObservedObject private var notificationSettings: NotificationSettingsManager
  @StateObject private var overrides = ChatNotificationOverridesModel()

  let onSelection: () -> Void

  init(
    notificationSettings: NotificationSettingsManager,
    onSelection: @escaping () -> Void
  ) {
    _notificationSettings = ObservedObject(wrappedValue: notificationSettings)
    self.onSelection = onSelection
  }

  var body: some View {
    List {
      QuietSection()

      Section("Control how you receive notifications") {
        NotificationSettingsItem(
          systemImage: "bell.fill",
          title: "All",
          description: "Receive all notifications",
          selected: notificationSettings.mode == .all,
          value: NotificationMode.all,
          onChange: {
            notificationSettings.mode = $0
            notificationSettings.disableDmNotifications = false
            close()
          }
        )

        NotificationSettingsItem(
          systemImage: "at",
          title: "Any message to you",
          description: "Mentions, direct messages, and replies to you. Recommended.",
          selected: notificationSettings.mode == .mentions || notificationSettings.mode == .importantOnly,
          value: NotificationMode.mentions,
          onChange: {
            notificationSettings.mode = $0
            notificationSettings.disableDmNotifications = false
            close()
          }
        )

        NotificationSettingsItem(
          systemImage: "at",
          title: "Only mentions",
          description: "Mentions and nudges still notify you",
          selected: notificationSettings.mode == .onlyMentions,
          value: NotificationMode.onlyMentions,
          onChange: { mode in
            notificationSettings.mode = mode
            notificationSettings.disableDmNotifications = true
            close()
          }
        )

        NotificationSettingsItem(
          systemImage: "bell.slash.fill",
          title: "None",
          description: "No notifications",
          selected: notificationSettings.mode == .none,
          value: NotificationMode.none,
          onChange: {
            notificationSettings.mode = $0
            notificationSettings.disableDmNotifications = false
            close()
          }
        )
      }

      if !overrideGroups.isEmpty {
        Section("Chats with their own setting") {
          ForEach(overrideGroups) { group in
            NavigationLink {
              ChatNotificationOverridesView(overrides: overrides)
            } label: {
              ChatNotificationOverrideLine(group: group)
            }
          }
        }
      }
    }
    .onAppear { overrides.start() }
    .listStyle(.plain)
    .contentMargins(.top, 8, for: .scrollContent)
    .contentMargins(.bottom, 8, for: .scrollContent)
  }

  private var overrideGroups: [ChatNotificationOverrideGroup] {
    ChatNotificationOverrideGroup.groups(overrides.chats, defaultMode: notificationSettings.mode)
  }

  private func close() {
    onSelection()
  }
}

struct NotificationSettingsIcon: View {
  var systemImage: String
  var isOn: Bool
  var fontSize: CGFloat = 18

  var body: some View {
    Circle()
      .fill(isOn ? Color(ThemeManager.shared.selected.accent) : Color(.systemGray5))
      .frame(width: 36, height: 36)
      .overlay {
        Image(systemName: systemImage)
          .font(.system(size: fontSize, weight: .medium))
          .foregroundStyle(isOn ? Color.white : Color(.systemGray))
      }
  }
}

private struct NotificationSettingsItem<Value: Equatable>: View {
  var systemImage: String
  var title: LocalizedStringResource
  var description: LocalizedStringResource
  var selected: Bool
  var value: Value
  var onChange: (Value) -> Void
  var iconFontSize: CGFloat?
  let theme = ThemeManager.shared.selected

  var body: some View {
    Button {
      onChange(value)
    } label: {
      HStack(spacing: 12) {
        NotificationSettingsIcon(systemImage: systemImage, isOn: selected, fontSize: iconFontSize ?? 18)

        VStack(alignment: .leading, spacing: 2) {
          Text(title)
            .font(.body)
            .fontWeight(.medium)

          Text(description)
            .font(.caption)
            .foregroundStyle(.secondary)
            .multilineTextAlignment(.leading)
            .fixedSize(horizontal: false, vertical: true)
        }
        .layoutPriority(1)

        Spacer(minLength: 8)

        Image(systemName: "checkmark")
          .font(.system(size: 16, weight: .semibold))
          .foregroundStyle(Color(theme.accent))
          .opacity(selected ? 1 : 0)
          .frame(width: 18, alignment: .trailing)
      }
      .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
    .animation(.easeOut(duration: 0.08), value: selected)
  }
}
