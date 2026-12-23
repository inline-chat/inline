import InlineKit
import InlineIOSUI
import InlineMessageLayout
import SwiftUI

/// The Lab page: features still being tried out. Its settings keep their `experimental` names.
struct ExperimentalView: View {
  @AppStorage(ExperimentalFeatureFlags.newThreadComposerKey)
  private var newThreadComposerEnabled = false

  @AppStorage(EarlyUploadSettings.enabledKey)
  private var earlyUploadsEnabled = true

  @AppStorage(MessageContextMenuFeature.preferenceKey)
  private var customContextMenuEnabled = true

  @AppStorage(TimelineFeature.preferenceKey)
  private var timelineEnabled = true

  @AppStorage(ExperimentalFeatureFlags.stickersKey)
  private var stickersEnabled = false

  @AppStorage(ExperimentalFeatureFlags.gifsKey)
  private var gifsEnabled = false

  @AppStorage(MessageAlbumView.layoutStyleKey)
  private var albumLayout = AlbumLayoutStyle.telegram.rawValue

  var body: some View {
    List {
      Section {
        VStack(spacing: 8) {
          Image(systemName: "testtube.2")
            .font(.system(size: 28))
            .foregroundStyle(.white)
            .frame(width: 56, height: 56)
            .background(.orange, in: RoundedRectangle(cornerRadius: 13, style: .continuous))
            .accessibilityHidden(true)
          Text("Lab")
            .font(.title2.bold())
          Text("These options are experimental. They may change or be removed in any future release.")
            .font(.subheadline)
            .foregroundStyle(.secondary)
            .multilineTextAlignment(.center)
        }
        .frame(maxWidth: .infinity)
        .padding(.vertical, 8)
        .accessibilityElement(children: .combine)
      }

      // Use the same purpose-based groups as macOS; see AGENTS.md when adding experiments.
      Section {
        SettingsItem(icon: "arrow.up.circle", iconColor: .green, title: String(localized: "Upload While Writing")) {
          Toggle("Upload While Writing", isOn: $earlyUploadsEnabled)
            .labelsHidden()
            .onChange(of: earlyUploadsEnabled) {
              // The share extension follows this setting from the copy the app writes for it.
              Task { await AppDataUpdater.shared.updateSharedData() }
            }
        }
      } header: {
        Text("Files")
      } footer: {
        Text("Upload While Writing: attachments start uploading when you add them, so messages send sooner. Removing one deletes what was uploaded. Off: uploads start when you send.")
      }

      Section {
        SettingsItem(icon: "square.and.pencil", iconColor: .orange, title: String(localized: "New Thread Composer")) {
          Toggle("New Thread Composer", isOn: $newThreadComposerEnabled)
            .labelsHidden()
        }
      } header: {
        Text("Threads")
      } footer: {
        Text("New Thread opens a composer so the thread starts from its first message. Off: New Thread creates an empty thread and opens it.")
      }

      Section {
        SettingsItem(
          icon: "contextualmenu.and.cursorarrow",
          iconColor: .indigo,
          title: String(localized: "Message Menu Text Selection")
        ) {
          Toggle("Message Menu Text Selection", isOn: $customContextMenuEnabled)
            .labelsHidden()
            .onChange(of: customContextMenuEnabled) { _, enabled in
              if enabled { MessageContextMenuFeature.resetCrashGuard() }
            }
        }
      } header: {
        Text("Messages")
      } footer: {
        Text("Holding a message opens Inline's menu, where you can select and quote part of the text. Turn it off to use the system menu. Reopen the chat after changing it.")
      }

      // Testers get these once the server has stickers and GIFs.
      if SettingsBuildAudience.isDebugBuild {
        Section {
          SettingsItem(icon: "face.smiling.inverse", iconColor: .yellow, title: String(localized: "Stickers")) {
            Toggle("Stickers", isOn: $stickersEnabled)
              .labelsHidden()
              .onChange(of: stickersEnabled) { _, enabled in
                if enabled { StickerLibraryStore.shared.start() }
              }
          }
        } footer: {
          Text("Work in progress. Send stickers, make packs, and add packs from Telegram, once they are turned on for Inline. Reopen the chat after changing it.")
        }

        Section {
          SettingsItem(icon: "photo.stack", iconColor: .pink, title: String(localized: "GIFs")) {
            Toggle("GIFs", isOn: $gifsEnabled)
              .labelsHidden()
              .onChange(of: gifsEnabled) { _, enabled in
                if enabled { GifStore.shared.start() }
              }
          }
        } footer: {
          Text("Work in progress. Send GIFs from the button in the composer, and keep the ones you like in My GIFs. Reopen the chat after changing it.")
        }
      }

      if SettingsBuildAudience.showsDebugTools {
        Section {
          SettingsItem(
            icon: "list.bullet.rectangle.fill",
            iconColor: .purple,
            title: String(localized: "New Message List")
          ) {
            Toggle("New Message List", isOn: $timelineEnabled)
              .labelsHidden()
          }
          SettingsItem(
            icon: "square.grid.2x2.fill",
            iconColor: .teal,
            title: String(localized: "Album Layout")
          ) {
            Picker("Album Layout", selection: $albumLayout) {
              // Islands are the Mac's minimal style.
              ForEach(AlbumLayoutStyle.allCases.filter { $0 != .islands }, id: \.rawValue) { style in
                Text(style.title).tag(style.rawValue)
              }
            }
            .labelsHidden()
          }
        } header: {
          Text("Developer Tools")
        } footer: {
          Text("Album Layout picks how photos sent together are drawn in the next message view. Reopen the chat after changing it.")
        }
      }
    }
    .listStyle(.insetGrouped)
    .navigationTitle("Lab")
    .navigationBarTitleDisplayMode(.inline)
  }
}

#Preview("Lab") {
  NavigationStack {
    ExperimentalView()
  }
}
