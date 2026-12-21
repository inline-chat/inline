import InlineKit
import SwiftUI

struct NotificationsSettingsDetailView: View {
  @StateObject private var appSettings = AppSettings.shared
  @ObservedObject private var notificationSettings = INUserSettings.current.notification

  var body: some View {
    Form {
      Section {
        Toggle(isOn: $notificationSettings.reactions) {
          SettingsRowLabel(
            .reactionNotifications,
            description: "Notify when someone reacts to your message."
          )
        }
        .settingsSearchAnchor(.reactionNotifications)
      } header: {
        SettingsSectionHeader("Notify Me For")
      }

      Section {
        Toggle(isOn: $appSettings.showDockBadgeUnreadDMs) {
          SettingsRowLabel(
            .dockBadge,
            description: "Show important unread chats on Inline's Dock icon."
          )
        }
        .settingsSearchAnchor(.dockBadge)
      } header: {
        SettingsSectionHeader("Dock")
      }

      Section {
        Toggle(isOn: $appSettings.notificationSoundEnabled) {
          SettingsRowLabel(.notificationSounds)
        }
        .settingsSearchAnchor(.notificationSounds)
      } header: {
        SettingsSectionHeader("Sound")
      }
    }
    .settingsFormStyle()
    .task {
      await INUserSettings.current.refresh(reason: .settingsPresentation)
    }
  }
}

#Preview {
  NotificationsSettingsDetailView()
}
