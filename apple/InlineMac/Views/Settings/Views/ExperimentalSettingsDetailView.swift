import Auth
import InlineKit
import InlineUI
import SwiftUI

struct ExperimentalSettingsDetailView: View {
  @Environment(\.dependencies) private var dependencies
  @ObservedObject private var auth = Auth.shared
  @AppStorage(ExperimentalFeatureFlags.fileBrowserKey) private var fileBrowserEnabled = false
  @StateObject private var settings = AppSettings.shared
  @AppStorage(ExperimentalFeatureFlags.newThreadAgentPickerKey)
  private var newThreadAgentPickerEnabled = false
  @AppStorage(SidebarAgents.rowNewThreadButtonKey)
  private var agentRowNewThreadEnabled = false

  @AppStorage(ExperimentalFeatureFlags.quickForwardKey)
  private var quickForwardEnabled = false
  @AppStorage(ExperimentalFeatureFlags.stickersKey)
  private var stickersEnabled = false
  @AppStorage(ExperimentalFeatureFlags.gifsKey)
  private var gifsEnabled = false
  @AppStorage(EarlyUploadSettings.enabledKey)
  private var earlyUploadsEnabled = true

  var body: some View {
    Form {
      Section {
        Text("These options are experimental. They may change or be removed in any future release.")
          .foregroundStyle(.secondary)
      }
      // Keep experiments grouped by purpose; see AGENTS.md before adding a section.
      agentsSection
      messagesSection
      filesSection
    }
    .settingsFormStyle()
  }

  private var agentsSection: some View {
    Section {
      if #available(macOS 26.0, *) {
        Toggle(isOn: $newThreadAgentPickerEnabled) {
          SettingsRowLabel(
            .newThreadAgentPicker,
            description: "Choose an agent in the new-thread composer and keep it for future threads. Starts with None."
          )
        }
        .settingsSearchAnchor(.newThreadAgentPicker)
      }
      Toggle(isOn: $agentRowNewThreadEnabled) {
        SettingsRowLabel(
          .sidebarAgentRowNewThread,
          description: "Show a + on agent chats in the sidebar that starts a new thread with the agent."
        )
      }
      .settingsSearchAnchor(.sidebarAgentRowNewThread)
      Toggle(isOn: $settings.richTextInlineMathEnabled) {
        SettingsRowLabel(
          .inlineMathAttachments,
          description: "Replace supported inline LaTeX with native formula attachments. Display formulas always render normally."
        )
      }
      .settingsSearchAnchor(.inlineMathAttachments)
    } header: {
      SettingsSectionHeader("Agents", subtitle: "Prompt workflows, agent controls, and rich responses.")
    }
  }

  private var messagesSection: some View {
    Section {
      Toggle(isOn: $quickForwardEnabled) {
        SettingsRowLabel(
          .quickForward,
          description: "Work in progress. Forward multiple messages with an optional message without opening another chat."
        )
      }
      .settingsSearchAnchor(.quickForward)
      Toggle(isOn: $settings.coreTextMessageTextEnabled) {
        SettingsRowLabel(
          .coreTextMessageText,
          description: "Draw message text with Inline's own text renderer instead of the system text view, for faster scrolling."
        )
      }
      .settingsSearchAnchor(.coreTextMessageText)
      Toggle(isOn: $settings.timelineMessageListEnabled) {
        SettingsRowLabel(
          .timelineMessageList,
          description: "A rewritten message list: trackpad scrolling that matches the system, no jumps when history loads, agent replies that grow a line at a time, and messages, composer and list moving in one animation."
        )
      }
      .settingsSearchAnchor(.timelineMessageList)
      if SettingsSearchItem.stickers.isAvailable {
        Toggle(isOn: $stickersEnabled) {
          SettingsRowLabel(
            .stickers,
            description: "Work in progress. Send stickers, make packs, and add packs from Telegram, once they are turned on for Inline."
          )
        }
        .settingsSearchAnchor(.stickers)
        .onChange(of: stickersEnabled) { _, enabled in
          if enabled { StickerLibraryStore.shared.start() }
        }
      }
      if SettingsSearchItem.gifs.isAvailable {
        Toggle(isOn: $gifsEnabled) {
          SettingsRowLabel(
            .gifs,
            description: "Work in progress. Send GIFs from the emoji button, and keep the ones you like in My GIFs."
          )
        }
        .settingsSearchAnchor(.gifs)
        .onChange(of: gifsEnabled) { _, enabled in
          if enabled { GifStore.shared.start() }
        }
      }
    } header: {
      SettingsSectionHeader("Messages")
    }
  }

  private var filesSection: some View {
    Section {
      Toggle(isOn: $fileBrowserEnabled) {
        SettingsRowLabel(.fileBrowser, description: "Browse files, images, and videos by chat in a separate Files window.")
      }
      .settingsSearchAnchor(.fileBrowser)
      .onChange(of: fileBrowserEnabled) { _, enabled in
        if !enabled { FilesWindowController.closeIfOpen() }
      }
      if fileBrowserEnabled, let dependencies {
        Button("Open Files") { FilesWindowController.show(dependencies: dependencies) }
          .disabled(auth.currentUserId == nil)
      }
      Toggle(isOn: $earlyUploadsEnabled) {
        SettingsRowLabel(
          .uploadWhileWriting,
          description: "Attachments start uploading when you add them, so messages send sooner. Removing one deletes what was uploaded. Off: uploads start when you send."
        )
      }
      .settingsSearchAnchor(.uploadWhileWriting)
    } header: {
      SettingsSectionHeader("Files")
    }
  }
}

#Preview {
  ExperimentalSettingsDetailView()
}
