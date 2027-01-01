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
    switch notificationSettings.mode {
      case .all: "bell"
      case .none: "bell.slash"
      case .mentions: "at"
      case .importantOnly: "at"
      case .onlyMentions: "at"
    }
  }
}

/// What the bell opens: Zen, quiet hours, the default for every chat, and the chats that don't follow it.
struct NotificationSettingsMenu: View {
  @ObservedObject var notificationSettings: NotificationSettingsManager
  @ObservedObject private var appSettings = AppSettings.shared
  @StateObject private var overrides = ChatNotificationOverridesModel()
  @State private var showsOverrides = false

  init(notificationSettings: NotificationSettingsManager) {
    self.notificationSettings = notificationSettings
  }

  var body: some View {
    Group {
      if showsOverrides {
        ChatNotificationOverridesList(
          groups: overrideGroups,
          onChange: setOverride,
          onBack: { showsOverrides = false }
        )
      } else {
        picker
      }
    }
    .frame(width: 290)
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
      // Header
      HStack {
        VStack(alignment: .leading, spacing: 0) {
          Text("Notifications")
            .font(.headline)

          Text("Control how you receive notifications")
            .font(.subheadline)
            .foregroundStyle(.secondary)
        }
      }.padding(.horizontal, 6)

      Divider().foregroundStyle(.tertiary)

      QuietControls(accentColor: themeAccentColor)

      Divider().foregroundStyle(.tertiary)

      VStack(alignment: .leading, spacing: 1) {
        NotificationSettingsItem(
          systemImage: "bell.fill",
          title: String(localized: "All"),
          description: String(localized: "Receive notifications for every message"),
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
          title: String(localized: "Any message to you"),
          description: String(localized: "Mentions, direct messages, and replies to you"),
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
          title: String(localized: "Only mentions"),
          description: String(localized: "Mentions and nudges still notify you"),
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
          description: String(localized: "Zero notifications"),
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

      if !overrideGroups.isEmpty {
        Divider().foregroundStyle(.tertiary)

        ChatNotificationOverrideLines(groups: overrideGroups, onOpen: { showsOverrides = true })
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
            color: selectedColor,
            foregroundColor: selectedForegroundColor,
            fontSize: iconFontSize ?? 16
          )

          VStack(alignment: .leading, spacing: 0) {
            Text(title)
              .font(.body)
            Text(description)
              .font(.caption)
              .foregroundStyle(.tertiary)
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
    .animation(.easeOut(duration: 0.08), value: selected)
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
