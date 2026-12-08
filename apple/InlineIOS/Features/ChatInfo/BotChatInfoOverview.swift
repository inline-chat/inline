import Auth
import InlineKit
import InlineUI
import SwiftUI

/// The owner's bot settings, opened from chat info. The settings page needs the
/// owner's bot record, which only the bot list returns.
struct OwnedBotSettingsDestination: View {
  let botUserID: Int64
  let model: IOSBotsSettingsModel

  @Environment(\.realtimeV2) private var realtimeV2
  @Environment(\.dismiss) private var dismiss
  @State private var didLoad = false

  var body: some View {
    Group {
      if model.bot(botUserID) != nil || didLoad {
        IOSManagedBotSettingsView(
          botID: botUserID,
          model: model,
          showsOpenChat: false,
          onDeleted: { dismiss() },
          copyToken: { BotsSettingsView.copyToken($0) }
        )
      } else {
        ProgressView()
          .frame(maxWidth: .infinity, maxHeight: .infinity)
      }
    }
    .task(id: botUserID) {
      await model.load(realtimeV2, failure: "Couldn’t load this bot. Go back and try again.")
      didLoad = true
    }
  }
}

// MARK: - Building blocks

/// "● Online" under a bot's name in its chat info header.
struct BotInfoStatusLine: View {
  let user: User
  @ObservedObject private var store = AgentWorkStateStore.shared

  var body: some View {
    if let status = BotStatusSummary.make(user: user, runtime: store.runtimeInfo(botUserID: user.id)) {
      HStack(spacing: 5) {
        Circle()
          .fill(status.tone.tint)
          .frame(width: 7, height: 7)
        Text(status.title)
      }
      .font(.callout)
      .foregroundStyle(.secondary)
      .accessibilityElement(children: .combine)
    }
  }
}

extension BotStatusSummary.Tone {
  var tint: Color {
    switch self {
    case .online: Color(uiColor: .systemGreen)
    case .offline: Color(uiColor: .systemGray)
    case .attention: Color(uiColor: .systemOrange)
    }
  }
}

/// A Settings-style row: a tinted symbol tile, a title, an optional value on
/// the trailing edge and an optional line under the title.
struct BotInfoRow<Value: View, Detail: View>: View {
  let systemImage: String
  let tint: Color
  let title: LocalizedStringKey
  var showsChevron = false
  let value: Value
  let detail: Detail

  init(
    systemImage: String,
    tint: Color,
    title: LocalizedStringKey,
    showsChevron: Bool = false,
    @ViewBuilder value: () -> Value,
    @ViewBuilder detail: () -> Detail = { EmptyView() }
  ) {
    self.systemImage = systemImage
    self.tint = tint
    self.title = title
    self.showsChevron = showsChevron
    self.value = value()
    self.detail = detail()
  }

  var body: some View {
    HStack(spacing: 12) {
      BotInfoIconTile(systemImage: systemImage, tint: tint)

      VStack(alignment: .leading, spacing: 2) {
        Text(title)
          .foregroundStyle(.primary)
        detail
          .font(.footnote)
          .lineLimit(3)
      }
      .frame(maxWidth: .infinity, alignment: .leading)

      value
        .lineLimit(1)

      if showsChevron {
        Image(systemName: "chevron.right")
          .font(.footnote.weight(.semibold))
          .foregroundStyle(.tertiary)
      }
    }
    .padding(.horizontal, 16)
    .padding(.vertical, 10)
    .frame(minHeight: 48)
    .contentShape(Rectangle())
  }
}

struct BotInfoIconTile: View {
  let systemImage: String
  let tint: Color

  var body: some View {
    Image(systemName: systemImage)
      .font(.system(size: 14, weight: .semibold))
      .foregroundStyle(.white)
      .frame(width: 29, height: 29)
      .background(tint.gradient, in: RoundedRectangle(cornerRadius: 7, style: .continuous))
      .accessibilityHidden(true)
  }
}
