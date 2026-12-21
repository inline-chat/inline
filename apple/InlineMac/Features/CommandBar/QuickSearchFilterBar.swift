import InlineKit
import InlineSearch
import SwiftUI

/// The message filters under the search field: a button for each, and the picked ones with their value.
/// Long values are cut to fit, so no filter narrows the results from out of sight.
struct QuickSearchFilterBar: View {
  let filters: [MessageSearchFilter]
  let onBegin: (MessageSearchFilter.Key) -> Void
  let onAdd: (MessageSearchFilter) -> Void
  let onRemove: (MessageSearchFilter.Key) -> Void

  var body: some View {
    HStack(spacing: 6) {
      ForEach(filters, id: \.key) { filter in
        QuickSearchFilterChip(title: filter.chipTitle) { onRemove(filter.key) }
      }
      Group {
        if isOpen(.from) {
          Button(String(localized: "From")) { onBegin(.from) }
        }
        if isOpen(.chat) {
          Button(String(localized: "In")) { onBegin(.chat) }
        }
        if isOpen(.kind) {
          Menu(String(localized: "Type")) {
            ForEach(MessageSearchFilters.Kind.allCases, id: \.self) { kind in
              Button(kind.title) { onAdd(.kind(kind)) }
            }
          }
        }
        if isOpen(.since) {
          Menu(String(localized: "Date")) {
            ForEach(QuickSearchDatePreset.allCases, id: \.self) { preset in
              Button(preset.title) { onAdd(.since(preset.start())) }
            }
          }
        }
      }
      .fixedSize()
    }
    .menuStyle(.button)
    .buttonStyle(QuickSearchFilterButtonStyle())
    .frame(maxWidth: .infinity, alignment: .leading)
    .frame(height: QuickSearchFilterButtonStyle.height)
  }

  private func isOpen(_ key: MessageSearchFilter.Key) -> Bool {
    filters.contains { $0.key == key } == false
  }
}

private struct QuickSearchFilterChip: View {
  let title: String
  let onRemove: () -> Void

  var body: some View {
    Button(action: onRemove) {
      HStack(spacing: 4) {
        Text(title).lineLimit(1)
        Image(systemName: "xmark").font(.system(size: 8, weight: .bold))
      }
    }
    .buttonStyle(QuickSearchFilterButtonStyle(isPicked: true))
    .help(title)
    .accessibilityHint(String(localized: "Removes this filter"))
  }
}

private struct QuickSearchFilterButtonStyle: ButtonStyle {
  static let height: CGFloat = 22
  var isPicked = false

  func makeBody(configuration: Configuration) -> some View {
    configuration.label
      .font(.system(size: 11, weight: .medium))
      .foregroundStyle(isPicked ? Color.accentColor : .secondary)
      .padding(.horizontal, 8)
      .frame(height: Self.height)
      .background(
        Capsule().fill(isPicked ? Color.accentColor.opacity(0.15) : Color.primary.opacity(0.06))
      )
      .opacity(configuration.isPressed ? 0.7 : 1)
      .contentShape(.capsule)
  }
}

enum QuickSearchDatePreset: CaseIterable {
  case today, week, month, year

  var title: String {
    switch self {
      case .today: String(localized: "Today")
      case .week: String(localized: "Past 7 Days")
      case .month: String(localized: "Past 30 Days")
      case .year: String(localized: "Past Year")
    }
  }

  func start(now: Date = Date(), calendar: Calendar = .current) -> Date {
    let today = calendar.startOfDay(for: now)
    let start: Date? = switch self {
      case .today: today
      case .week: calendar.date(byAdding: .day, value: -7, to: today)
      case .month: calendar.date(byAdding: .day, value: -30, to: today)
      case .year: calendar.date(byAdding: .year, value: -1, to: today)
    }
    return start ?? today
  }
}

extension MessageSearchFilters.Kind {
  var title: String {
    switch self {
      case .photos: String(localized: "Photos")
      case .videos: String(localized: "Videos")
      case .files: String(localized: "Files")
      case .links: String(localized: "Links")
    }
  }
}

extension MessageSearchFilter {
  /// The value alone, in the list that suggests it.
  var valueTitle: String {
    switch self {
      case let .from(_, name): name
      case let .chat(_, title): title
      case let .kind(kind): kind.title
      case .since, .before: chipTitle
    }
  }

  var chipTitle: String {
    switch self {
      case let .from(_, name): String(localized: "From \(name)")
      case let .chat(_, title): String(localized: "In \(title)")
      case let .kind(kind): kind.title
      case let .since(date): String(localized: "Since \(Self.day(date))")
      case let .before(date): String(localized: "Before \(Self.day(date))")
    }
  }

  var symbol: String {
    switch self {
      case .from: "person.fill"
      case .chat: "bubble.fill"
      case .kind(.photos): "photo"
      case .kind(.videos): "video.fill"
      case .kind(.files): "doc.fill"
      case .kind(.links): "link"
      case .since, .before: "calendar"
    }
  }

  private static func day(_ date: Date) -> String {
    date.formatted(date: .abbreviated, time: .omitted)
  }
}
