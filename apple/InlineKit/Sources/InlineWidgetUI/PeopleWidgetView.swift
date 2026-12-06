import Foundation
import InlineSharedSnapshot
import SwiftUI
import WidgetKit

/// What tapping someone in the People widget does.
public enum WidgetPersonAction: Sendable {
  /// Opens the new thread composer with them mentioned. With an agent, the thread is theirs.
  case newThread
  /// Opens the direct message.
  case directMessage

  func url(for person: WidgetPerson) -> URL? {
    let link = switch self {
    case .newThread: person.newThreadLink ?? person.directMessageLink
    case .directMessage: person.directMessageLink ?? person.newThreadLink
    }
    return link.flatMap(URL.init(string:))
  }

  /// The app writes new thread links only where it has the composer (iOS 26); elsewhere a tap
  /// opens the direct message, and the widget says so.
  func resolved(for people: [WidgetPerson]) -> WidgetPersonAction {
    self == .newThread && people.contains(where: { $0.newThreadLink == nil }) ? .directMessage : self
  }
}

/// One-tap threads with the people and agents the user works with.
public struct PeopleWidgetView: View {
  let content: WidgetContent
  let chosenUserIDs: [Int64]
  let action: WidgetPersonAction
  let layout: WidgetLayout

  public init(content: WidgetContent, chosenUserIDs: [Int64], action: WidgetPersonAction, layout: WidgetLayout) {
    self.content = content
    self.chosenUserIDs = chosenUserIDs
    self.action = action
    self.layout = layout
  }

  public var body: some View {
    switch content {
    case let .snapshot(snapshot):
      let people = WidgetSelection.people(
        in: snapshot,
        chosen: chosenUserIDs,
        limit: WidgetSelection.peopleCapacity(for: layout)
      )
      if people.isEmpty {
        WidgetMessageView(text: String(localized: "Choose people or agents"), systemImage: "person.2", layout: layout)
          .widgetURL(snapshot.newThreadLink.flatMap(URL.init(string:)))
      } else {
        peopleBody(people, snapshot: snapshot)
      }
    case .signedOut:
      WidgetMessageView(text: String(localized: "Sign in to Inline"), systemImage: "person.crop.circle", layout: layout)
    case .openApp:
      WidgetMessageView(text: String(localized: "Open Inline to set up"), systemImage: "person.2", layout: layout)
    }
  }

  @ViewBuilder
  private func peopleBody(_ people: [WidgetPerson], snapshot: WidgetChatsSnapshot) -> some View {
    let action = self.action.resolved(for: people)
    switch layout {
    case .small:
      SmallPersonView(person: people[0], action: action)
        .widgetURL(action.url(for: people[0]))
    case .medium, .large, .extraLarge:
      VStack(alignment: .leading, spacing: 8) {
        HStack(spacing: 6) {
          Label(action == .newThread ? String(localized: "New thread with") : String(localized: "Message"), systemImage: action.systemImage)
            .font(.subheadline.weight(.semibold))
            .foregroundStyle(Color.accentColor)
            .widgetAccentable()
            .lineLimit(1)
          Spacer(minLength: 0)
        }
        .frame(height: 20)
        PeopleGrid(people: people, action: action, columns: 4, avatarSize: 50)
      }
    case .circular:
      ZStack(alignment: .bottomTrailing) {
        WidgetAvatar(person: people[0], size: 60)
          .frame(maxWidth: .infinity, maxHeight: .infinity)
        Image(systemName: action == .newThread ? "plus.circle.fill" : "message.circle.fill")
          .font(.system(size: 18))
          .widgetAccentable()
      }
      .widgetURL(action.url(for: people[0]))
    case .rectangular:
      HStack(spacing: 8) {
        WidgetAvatar(person: people[0], size: 40)
        VStack(alignment: .leading, spacing: 0) {
          Text(people[0].name)
            .font(.headline)
            .lineLimit(1)
            .widgetAccentable()
          Label(action.title, systemImage: action.systemImage)
            .font(.caption)
            .lineLimit(1)
        }
        Spacer(minLength: 0)
      }
      .widgetURL(action.url(for: people[0]))
    case .inline:
      Label("\(action.title): \(people[0].shortName)", systemImage: action.systemImage)
        .widgetURL(action.url(for: people[0]))
    }
  }
}

extension WidgetPersonAction {
  var title: String {
    switch self {
    case .newThread: String(localized: "New Thread")
    case .directMessage: String(localized: "Message")
    }
  }

  var systemImage: String {
    switch self {
    case .newThread: "square.and.pencil"
    case .directMessage: "bubble.left.fill"
    }
  }
}

private struct SmallPersonView: View {
  let person: WidgetPerson
  let action: WidgetPersonAction

  var body: some View {
    VStack(alignment: .leading, spacing: 0) {
      PersonAvatar(person: person, size: 56)
      Spacer(minLength: 6)
      Text(person.name)
        .font(.subheadline.weight(.semibold))
        .lineLimit(1)
      Text(person.isOwnBot ? String(localized: "Your agent") : person.isBot ? String(localized: "Agent") : " ")
        .font(.caption)
        .foregroundStyle(.secondary)
        .lineLimit(1)
      Spacer(minLength: 6)
      Label(action.title, systemImage: action.systemImage)
        .font(.caption.weight(.semibold))
        .foregroundStyle(Color.accentColor)
        .lineLimit(1)
        .padding(.horizontal, 10)
        .padding(.vertical, 6)
        .frame(maxWidth: .infinity)
        .background(Capsule().fill(Color.accentColor.opacity(0.14)))
        .widgetAccentable()
    }
    .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .leading)
  }
}

private struct PeopleGrid: View {
  let people: [WidgetPerson]
  let action: WidgetPersonAction
  let columns: Int
  let avatarSize: CGFloat

  var body: some View {
    let rows = stride(from: 0, to: people.count, by: columns).map { Array(people[$0 ..< min($0 + columns, people.count)]) }
    VStack(spacing: 8) {
      ForEach(Array(rows.enumerated()), id: \.offset) { _, row in
        HStack(alignment: .top, spacing: 0) {
          ForEach(row) { person in
            PersonCell(person: person, action: action, avatarSize: avatarSize)
              .frame(maxWidth: .infinity)
          }
          ForEach(0 ..< (columns - row.count), id: \.self) { _ in
            Color.clear.frame(maxWidth: .infinity, maxHeight: 1)
          }
        }
      }
    }
    .frame(maxWidth: .infinity, maxHeight: .infinity)
  }
}

private struct PersonCell: View {
  let person: WidgetPerson
  let action: WidgetPersonAction
  let avatarSize: CGFloat

  var body: some View {
    let cell = VStack(spacing: 4) {
      PersonAvatar(person: person, size: avatarSize)
      Text(person.shortName)
        .font(.caption.weight(.medium))
        .lineLimit(1)
    }
    WidgetLink(url: action.url(for: person)) { cell }
  }
}

private struct PersonAvatar: View {
  let person: WidgetPerson
  let size: CGFloat

  var body: some View {
    WidgetAvatar(person: person, size: size)
      .overlay(alignment: .bottomTrailing) {
        if person.isBot {
          AgentMark(size: size * 0.36)
            .offset(x: size * 0.04, y: size * 0.04)
        }
      }
  }
}
