import InlineKit
import SwiftUI

/// A button that opens the notification settings popover for iOS.
struct NotificationSettingsButton: View {
  @ObservedObject private var notificationSettings: NotificationSettingsManager
  @ObservedObject private var zen = ZenMode.shared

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

  /// There is no pill on the phone, so the bell itself says that Zen is on.
  var notificationIcon: String {
    zen.isOn ? "apple.meditate" : notificationSettings.mode.systemImage
  }

  private var accessibilityValue: Text {
    zen.isOn ? Text("Zen") : Text(notificationSettings.mode.valueTitle)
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
      "All DMs and @mentions"
    case .onlyMentions:
      "Only @mentions"
    case .none:
      "None"
    }
  }
}

/// The pages the bell menu opens.
enum NotificationMenuPage: Hashable {
  case nightSchedule, chats
}

/// What the bell opens, as tall as the page on top.
struct NotificationSettingsPopoverContent: View {
  let notificationSettings: NotificationSettingsManager
  let onSelection: () -> Void

  @StateObject private var overrides = ChatNotificationOverridesModel()
  @State private var path: [NotificationMenuPage] = []
  @State private var pageHeights: [NotificationMenuPage: Double] = [:]
  /// Kept for the next time, so that the menu opens at the right height.
  @AppStorage("notificationMenuHeight") private var menuHeight = 520.0

  var body: some View {
    NavigationStack(path: $path) {
      NotificationSettingsList(
        notificationSettings: notificationSettings,
        overrides: overrides,
        onSelection: onSelection
      )
      .onListHeightChange { height in
        // Shorter than its own choices: the list doesn't have its rows yet.
        if height > 250 { menuHeight = height }
      }
      .navigationTitle("Notifications")
      .navigationBarTitleDisplayMode(.inline)
      .navigationDestination(for: NotificationMenuPage.self) { page in
        Group {
          switch page {
          case .nightSchedule: NightScheduleView()
          case .chats: ChatNotificationOverridesView(overrides: overrides)
          }
        }
        .onListHeightChange { pageHeights[page] = max($0, 200) }
      }
    }
    .frame(idealWidth: 360, idealHeight: path.last.flatMap { pageHeights[$0] } ?? menuHeight)
    .onAppear { overrides.start() }
    .task {
      await INUserSettings.current.refresh(reason: .notificationPresentation)
    }
  }
}

private extension View {
  /// How tall a list is with everything on it, the title above it included.
  func onListHeightChange(_ action: @escaping (Double) -> Void) -> some View {
    onScrollGeometryChange(for: Double.self) { geometry in
      (geometry.contentSize.height + geometry.contentInsets.top + geometry.contentInsets.bottom).rounded(.up)
    } action: { _, height in
      action(height)
    }
  }
}

private struct NotificationSettingsList: View {
  @ObservedObject private var notificationSettings: NotificationSettingsManager
  @ObservedObject private var overrides: ChatNotificationOverridesModel
  @ObservedObject private var zen = ZenMode.shared

  let onSelection: () -> Void

  init(
    notificationSettings: NotificationSettingsManager,
    overrides: ChatNotificationOverridesModel,
    onSelection: @escaping () -> Void
  ) {
    _notificationSettings = ObservedObject(wrappedValue: notificationSettings)
    _overrides = ObservedObject(wrappedValue: overrides)
    self.onSelection = onSelection
  }

  var body: some View {
    List {
      ZenSection()

      Section {
        NotificationSettingsItem(
          systemImage: "bell.fill",
          title: "All",
          description: "Every message",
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
          title: "All DMs and @mentions",
          description: "Replies to you too. Recommended.",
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
          title: "Only @mentions",
          description: "And nudges",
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
          description: "Urgent nudges only",
          selected: notificationSettings.mode == .none,
          value: NotificationMode.none,
          onChange: {
            notificationSettings.mode = $0
            notificationSettings.disableDmNotifications = false
            close()
          }
        )
      }

      Section {
        NightScheduleLine()

        ForEach(overrideGroups) { group in
          NavigationLink(value: NotificationMenuPage.chats) {
            ChatNotificationOverrideLine(group: group)
          }
        }
      }
    }
    .listStyle(.insetGrouped)
    .listSectionSpacing(.compact)
    .animation(.easeOut(duration: 0.2), value: zen.isOn)
  }

  private var overrideGroups: [ChatNotificationOverrideGroup] {
    ChatNotificationOverrideGroup.groups(overrides.chats, defaultMode: notificationSettings.mode)
  }

  private func close() {
    onSelection()
  }
}

/// A row of the bell menu: a picture, a name, and what it does.
struct NotificationSettingsLabel: View {
  var systemImage: String
  var title: Text
  /// How many more than the title names.
  var more = 0
  var description: Text
  var isOn = false
  /// The user's own choice while Zen is on: still marked, for when Zen ends.
  var isWaiting = false

  private var accent: Color { Color(ThemeManager.shared.selected.accent) }

  var body: some View {
    HStack(spacing: 12) {
      Circle()
        .fill(isOn ? accent.opacity(isWaiting ? 0.24 : 1) : Color(.secondarySystemFill))
        .frame(width: 36, height: 36)
        .overlay {
          Image(systemName: systemImage)
            .font(.system(size: 18, weight: .medium))
            .foregroundStyle(isOn ? (isWaiting ? accent : .white) : .secondary)
        }

      VStack(alignment: .leading, spacing: 2) {
        HStack(spacing: 4) {
          title
            .fontWeight(.medium)
            .lineLimit(1)
          if more > 0 {
            Text(verbatim: "+\(more)")
              .foregroundStyle(.secondary)
              .fixedSize()
          }
        }
        .font(.body)

        description
          .font(.caption)
          .foregroundStyle(.secondary)
          .multilineTextAlignment(.leading)
          .fixedSize(horizontal: false, vertical: true)
      }
      .layoutPriority(1)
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

  @ObservedObject private var zen = ZenMode.shared

  var body: some View {
    Button {
      onChange(value)
    } label: {
      HStack(spacing: 8) {
        NotificationSettingsLabel(
          systemImage: systemImage,
          title: Text(title),
          description: Text(description),
          isOn: selected,
          isWaiting: zen.isOn
        )

        Spacer(minLength: 0)

        if selected {
          Image(systemName: "checkmark")
            .font(.system(size: 16, weight: .semibold))
            .foregroundStyle(Color(ThemeManager.shared.selected.accent))
        }
      }
      .contentShape(Rectangle())
      .opacity(zen.isOn ? (selected ? 0.85 : 0.5) : 1)
    }
    .buttonStyle(.plain)
    .animation(.easeOut(duration: 0.08), value: selected)
  }
}
