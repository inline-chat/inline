import AppKit
import InlineKit
import Logger
import SwiftUI

/// A button that opens the notification settings popover used in home sidebar
struct NotificationSettingsButton: View {
  enum Style {
    case standard
    case sidebarFooter
  }

  private let style: Style
  @EnvironmentObject private var notificationSettings: NotificationSettingsManager
  @ObservedObject private var zen = ZenMode.shared

  @State private var presented = false

  init(style: Style = .standard) {
    self.style = style
  }

  private var buttonSize: CGFloat {
    switch style {
      case .standard:
        Theme.sidebarTitleIconSize
      case .sidebarFooter:
        SidebarFooterMetrics.buttonSize
    }
  }

  var body: some View {
    button
      .popover(isPresented: $presented, arrowEdge: .trailing) {
        NotificationSettingsMenu(notificationSettings: notificationSettings)
      }
  }

  @ViewBuilder
  private var button: some View {
    let button = Button {
      presented.toggle()
    } label: {
      iconImage
        .frame(
          width: buttonSize,
          height: buttonSize,
          alignment: .center
        )
        .transition(.asymmetric(
          insertion: .scale.combined(with: .opacity),
          removal: .scale.combined(with: .opacity)
        ))
        .animation(.easeOut(duration: 0.2), value: notificationIcon)
    }

    switch style {
      case .standard:
        button.buttonStyle(.plain)
      case .sidebarFooter:
        button
    }
  }

  @ViewBuilder
  private var iconImage: some View {
    let image = Image(systemName: notificationIcon)
    switch style {
      case .standard:
        image
          .font(.system(size: 16, weight: .regular))
          .foregroundStyle(.tertiary)
      case .sidebarFooter:
        image
          .font(SidebarFooterMetrics.iconFont)
          .foregroundStyle(Color(NSColor.tertiaryLabelColor))
    }
  }

  var notificationIcon: String {
    if zen.isOn { return "apple.meditate" }
    return switch notificationSettings.mode {
      case .all: "bell"
      case .none: "bell.slash"
      case .mentions: "at"
      case .importantOnly: "at"
      case .onlyMentions: "at"
    }
  }
}

/// What the bell opens: Zen, the default for every chat, the night schedule, and the chats with their own setting.
struct NotificationSettingsMenu: View {
  private enum Page { case main, nightSchedule, chats }

  @ObservedObject var notificationSettings: NotificationSettingsManager
  @ObservedObject private var appSettings = AppSettings.shared
  @ObservedObject private var zen = ZenMode.shared
  @StateObject private var overrides = ChatNotificationOverridesModel()
  @State private var page = Page.main

  init(notificationSettings: NotificationSettingsManager) {
    self.notificationSettings = notificationSettings
  }

  var body: some View {
    Group {
      switch page {
      case .main:
        picker
      case .nightSchedule:
        NightScheduleControls(accentColor: themeAccentColor, onBack: { page = .main })
      case .chats:
        ChatNotificationOverridesList(
          groups: overrideGroups,
          onChange: setOverride,
          onBack: { page = .main }
        )
      }
    }
    .frame(width: 300)
    .padding(.vertical, 10)
    .padding(.horizontal, 8)
    .onAppear { overrides.start() }
    .task {
      await INUserSettings.current.refresh(reason: .notificationPresentation)
    }
  }

  private var overrideGroups: [ChatNotificationOverrideGroup] {
    ChatNotificationOverrideGroup.groups(overrides.chats, defaultMode: notificationSettings.mode)
  }

  private func setOverride(_ selection: DialogNotificationSettingSelection, for peer: Peer) {
    Task {
      do {
        try await overrides.set(selection, for: peer)
      } catch is CancellationError {
        return
      } catch {
        Log.shared.error("Failed to update dialog notification settings", error: error)
        ToastCenter.shared.showError(String(localized: "Could not update notifications"))
      }
    }
  }

  @ViewBuilder
  private var picker: some View {
    VStack(alignment: .leading, spacing: 4) {
      Text("Notifications")
        .font(.headline)
        .padding(.horizontal, 6)

      Divider().foregroundStyle(.tertiary)

      NotificationSwitchRow(
        systemImage: "apple.meditate",
        title: String(localized: "Zen"),
        description: String(localized: "Urgent nudges only, no badge"),
        accentColor: themeAccentColor,
        isOn: Binding(get: { zen.isOn }, set: { zen.set($0) })
      )

      Divider().foregroundStyle(.tertiary)

      VStack(alignment: .leading, spacing: 1) {
        NotificationSettingsItem(
          systemImage: "bell.fill",
          title: String(localized: "All"),
          description: String(localized: "Every message"),
          selected: notificationSettings.mode == .all,
          selectedColor: themeAccentColor,
          selectedForegroundColor: .white,
          value: NotificationMode.all,
          onChange: {
            notificationSettings.mode = $0
            notificationSettings.disableDmNotifications = false

          },
        )

        NotificationSettingsItem(
          systemImage: "at",
          title: String(localized: "All DMs and @mentions"),
          description: String(localized: "Replies to you too"),
          selected: notificationSettings.mode == .mentions,
          selectedColor: themeAccentColor,
          selectedForegroundColor: .white,
          value: NotificationMode.mentions,
          onChange: {
            notificationSettings.mode = $0
            notificationSettings.disableDmNotifications = false

          }
        )

        NotificationSettingsItem(
          systemImage: "at",
          title: String(localized: "Only @mentions"),
          description: String(localized: "And nudges"),
          selected: notificationSettings.mode == .onlyMentions,
          selectedColor: themeAccentColor,
          selectedForegroundColor: .white,
          value: NotificationMode.onlyMentions,
          onChange: { mode in
            notificationSettings.mode = mode
            notificationSettings.disableDmNotifications = true
          }
        )

        NotificationSettingsItem(
          systemImage: "bell.slash.fill",
          title: String(localized: "None"),
          description: String(localized: "Urgent nudges only. Stays until you change it"),
          selected: notificationSettings.mode == .none,
          selectedColor: themeAccentColor,
          selectedForegroundColor: .white,
          value: NotificationMode.none,
          onChange: {
            notificationSettings.mode = $0
            notificationSettings.disableDmNotifications = false
          },
        )
      }

      Divider().foregroundStyle(.tertiary)

      VStack(alignment: .leading, spacing: 1) {
        NotificationMenuLine(systemImage: "moon.fill", onOpen: { page = .nightSchedule }) {
          Text("Night schedule")
          Text((notificationSettings.nightSchedule ?? .suggested).summary)
            .foregroundStyle(.secondary)
        }
        ForEach(overrideGroups) { group in
          ChatNotificationOverrideLine(group: group, onOpen: { page = .chats })
        }
      }
    }
  }

  private var themeAccentColor: Color {
    _ = appSettings.themeRevision
    return Color(nsColor: Theme.accentColor)
  }
}

struct NotificationSettingsIcon: View {
  var systemImage: String
  var isOn: Bool
  var color: Color
  var foregroundColor: Color = .white
  var fontSize: CGFloat = 16

  var body: some View {
    Circle()
      .fill(isOn ? color : .secondary.opacity(0.3))
      .frame(width: 30, height: 30)
      .overlay {
        Image(systemName: systemImage)
          .font(.system(size: fontSize, weight: .regular))
          .foregroundStyle(isOn ? foregroundColor : .secondary.opacity(0.9))
          .frame(width: 28, height: 28, alignment: .center)
      }
  }
}

private struct NotificationSettingsItem<Value: Equatable>: View {
  var systemImage: String
  var title: String
  var description: String
  var selected: Bool
  var selectedColor: Color
  var selectedForegroundColor: Color
  var value: Value
  var onChange: (Value) -> Void
  var iconFontSize: CGFloat? = nil

  /// During Zen the user's own choice stays marked, for when Zen ends.
  @ObservedObject private var zen = ZenMode.shared
  @State private var hovered = false

  var body: some View {
    HStack(spacing: 8) {
      Button {
        onChange(value)
      } label: {
        HStack(spacing: 8) {
          NotificationSettingsIcon(
            systemImage: systemImage,
            isOn: selected,
            color: zen.isOn ? selectedColor.opacity(0.24) : selectedColor,
            foregroundColor: zen.isOn ? selectedColor : selectedForegroundColor,
            fontSize: iconFontSize ?? 16
          )

          VStack(alignment: .leading, spacing: 0) {
            Text(title)
              .font(.body)
            Text(description)
              .font(.caption)
              .foregroundStyle(.secondary)
              .padding(.top, -1)
              .lineLimit(1)
          }

          Spacer()
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .contentShape(Rectangle())
      }
      .buttonStyle(.plain)
      .focusEffectDisabled(true)
      .frame(maxWidth: .infinity, alignment: .leading)
    }
    .frame(maxWidth: .infinity, alignment: .leading)
    .opacity(zen.isOn ? (selected ? 0.85 : 0.5) : 1)
    .animation(.easeOut(duration: 0.08), value: selected)
    .animation(.easeOut(duration: 0.15), value: zen.isOn)
    .padding(4)
    .background(
      RoundedRectangle(cornerRadius: 10)
        .fill(hovered ? Color.secondary.opacity(0.2) : Color.clear)
        .animation(.easeOut(duration: 0.1), value: hovered)
    )
    .onHover { hovered in
      self.hovered = hovered
    }
  }
}

#Preview {
  NotificationSettingsButton()
    .previewsEnvironmentForMac(.populated)
}
