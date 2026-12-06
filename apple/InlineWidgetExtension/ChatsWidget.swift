import InlineSharedSnapshot
import InlineWidgetUI
import SwiftUI
import WidgetKit

// The app writes the snapshot and reloads these timelines when it changes; the notification
// service extension patches it for new messages and reads while the app is suspended. Widgets
// never open the database or the network.

struct SnapshotEntry<Configuration: Sendable>: TimelineEntry {
  let date: Date
  let content: WidgetContent
  let configuration: Configuration
  /// The widget gallery or configuration preview, not a placed widget.
  var isPreview = false
}

/// One entry now, and a refresh after midnight so "today" times turn into weekdays.
private func makeTimeline<Configuration>(_ entry: SnapshotEntry<Configuration>) -> Timeline<SnapshotEntry<Configuration>> {
  let midnight = Calendar.current.startOfDay(for: Date()).addingTimeInterval(24 * 60 * 60 + 60)
  return Timeline(entries: [entry], policy: .after(midnight))
}

/// The gallery shows sample chats until the app has written real ones.
private func previewContent(_ context: TimelineProviderContext) -> WidgetContent {
  let content = WidgetSnapshotSource.read()
  if context.isPreview, case .snapshot = content { return content }
  return context.isPreview ? .snapshot(.sample()) : content
}

extension WidgetLayout {
  init(_ family: WidgetFamily) {
    switch family {
    case .systemSmall: self = .small
    case .systemMedium: self = .medium
    case .systemLarge: self = .large
    case .systemExtraLarge: self = .extraLarge
    case .accessoryCircular: self = .circular
    case .accessoryRectangular: self = .rectangular
    case .accessoryInline: self = .inline
    @unknown default: self = .medium
    }
  }
}

// MARK: - Inbox

struct InboxWidget: Widget {
  var body: some WidgetConfiguration {
    // Same kind as the original Chats widget, so widgets people already placed carry over.
    AppIntentConfiguration(kind: WidgetChatsSnapshot.widgetKind, intent: InboxWidgetIntent.self, provider: InboxProvider()) { entry in
      InboxEntryView(entry: entry)
    }
    .configurationDisplayName("Inbox")
    .description("Recent, unread or pinned chats, or one space. Updates as messages arrive.")
    .supportedFamilies([
      .systemSmall,
      .systemMedium,
      .systemLarge,
      .accessoryCircular,
      .accessoryRectangular,
      .accessoryInline,
    ])
  }
}

struct InboxProvider: AppIntentTimelineProvider {
  typealias Entry = SnapshotEntry<InboxWidgetIntent>

  func placeholder(in _: Context) -> Entry {
    Entry(date: Date(), content: .snapshot(.sample()), configuration: InboxWidgetIntent())
  }

  func snapshot(for configuration: InboxWidgetIntent, in context: Context) async -> Entry {
    Entry(date: Date(), content: previewContent(context), configuration: configuration)
  }

  func timeline(for configuration: InboxWidgetIntent, in _: Context) async -> Timeline<Entry> {
    makeTimeline(Entry(date: Date(), content: WidgetSnapshotSource.read(), configuration: configuration))
  }

  func recommendations() -> [AppIntentRecommendation<InboxWidgetIntent>] {
    [
      AppIntentRecommendation(intent: InboxWidgetIntent(filter: .unread), description: "Unread"),
      AppIntentRecommendation(intent: InboxWidgetIntent(filter: .recent), description: "Recent"),
    ]
  }
}

struct InboxEntryView: View {
  @Environment(\.widgetFamily) private var family
  let entry: SnapshotEntry<InboxWidgetIntent>

  var body: some View {
    InboxWidgetView(content: entry.content, filter: entry.configuration.resolvedFilter, layout: WidgetLayout(family))
      .containerBackground(.background, for: .widget)
  }
}

// MARK: - One chat

struct ChatWidget: Widget {
  var body: some WidgetConfiguration {
    AppIntentConfiguration(kind: WidgetChatsSnapshot.chatWidgetKind, intent: ChatWidgetIntent.self, provider: ChatProvider()) { entry in
      ChatEntryView(entry: entry)
    }
    .configurationDisplayName("Chat")
    .description("Keep one chat or person in view, with their latest message.")
    .supportedFamilies([
      .systemSmall,
      .systemMedium,
      .accessoryCircular,
      .accessoryRectangular,
      .accessoryInline,
    ])
  }
}

struct ChatProvider: AppIntentTimelineProvider {
  typealias Entry = SnapshotEntry<ChatWidgetIntent>

  func placeholder(in _: Context) -> Entry {
    Entry(date: Date(), content: .snapshot(.sample()), configuration: ChatWidgetIntent(), isPreview: true)
  }

  func snapshot(for configuration: ChatWidgetIntent, in context: Context) async -> Entry {
    Entry(date: Date(), content: previewContent(context), configuration: configuration, isPreview: context.isPreview)
  }

  func timeline(for configuration: ChatWidgetIntent, in _: Context) async -> Timeline<Entry> {
    if let chat = configuration.chat { WidgetSnapshotSource.recordPicks(chatKeys: [chat.id]) }
    return makeTimeline(Entry(date: Date(), content: WidgetSnapshotSource.read(), configuration: configuration))
  }
}

struct ChatEntryView: View {
  @Environment(\.widgetFamily) private var family
  let entry: SnapshotEntry<ChatWidgetIntent>

  var body: some View {
    ChatWidgetView(
      content: entry.content,
      chatKey: entry.configuration.chat?.id,
      showsLatestWhenUnset: entry.isPreview,
      layout: WidgetLayout(family)
    )
      .containerBackground(.background, for: .widget)
  }
}

// MARK: - People

struct PeopleWidget: Widget {
  var body: some WidgetConfiguration {
    AppIntentConfiguration(kind: WidgetChatsSnapshot.peopleWidgetKind, intent: PeopleWidgetIntent.self, provider: PeopleProvider()) { entry in
      PeopleEntryView(entry: entry)
    }
    .configurationDisplayName("New Thread")
    .description("Start a thread with your agent or someone you work with in one tap.")
    .supportedFamilies([
      .systemSmall,
      .systemMedium,
      .accessoryCircular,
      .accessoryRectangular,
      .accessoryInline,
    ])
  }
}

struct PeopleProvider: AppIntentTimelineProvider {
  typealias Entry = SnapshotEntry<PeopleWidgetIntent>

  func placeholder(in _: Context) -> Entry {
    Entry(date: Date(), content: .snapshot(.sample()), configuration: PeopleWidgetIntent())
  }

  func snapshot(for configuration: PeopleWidgetIntent, in context: Context) async -> Entry {
    Entry(date: Date(), content: previewContent(context), configuration: configuration)
  }

  func timeline(for configuration: PeopleWidgetIntent, in _: Context) async -> Timeline<Entry> {
    WidgetSnapshotSource.recordPicks(userIDs: configuration.people?.map { Int64($0.id) } ?? [])
    return makeTimeline(Entry(date: Date(), content: WidgetSnapshotSource.read(), configuration: configuration))
  }
}

struct PeopleEntryView: View {
  @Environment(\.widgetFamily) private var family
  let entry: SnapshotEntry<PeopleWidgetIntent>

  var body: some View {
    PeopleWidgetView(
      content: entry.content,
      chosenUserIDs: entry.configuration.people?.map { Int64($0.id) } ?? [],
      action: entry.configuration.action.action,
      layout: WidgetLayout(family)
    )
    .containerBackground(.background, for: .widget)
  }
}
