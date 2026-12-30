import Foundation
import InlineKit

/// One filter picked in a search bar, with what its chip shows.
public enum MessageSearchFilter: Sendable, Hashable {
  case from(userId: Int64, name: String)
  case chat(Peer, title: String)
  case kind(MessageSearchFilters.Kind)
  /// From the start of this day on.
  case since(Date)
  /// Up to the start of this day.
  case before(Date)

  /// What people type before the colon. A search has at most one filter of each.
  public enum Key: String, Sendable, Hashable, CaseIterable {
    case from
    case chat = "in"
    case kind = "has"
    case since = "after"
    case before
  }

  public var key: Key {
    switch self {
      case .from: .from
      case .chat: .chat
      case .kind: .kind
      case .since: .since
      case .before: .before
    }
  }

  /// A filter typed in full. Nil for a person or a chat, which is picked from a list.
  init?(typed word: Substring, calendar: Calendar) {
    guard let colon = word.firstIndex(of: ":"), let key = Key(rawValue: word[..<colon].lowercased()) else { return nil }
    let value = word[word.index(after: colon)...].lowercased()
    switch key {
      case .from, .chat: return nil
      case .kind:
        guard let kind = MessageSearchFilters.Kind(rawValue: value) ?? .init(rawValue: value + "s") else { return nil }
        self = .kind(kind)
      case .since, .before:
        guard let day = MessageSearchFilterInput.day(value, calendar: calendar) else { return nil }
        self = key == .since ? .since(day) : .before(day)
    }
  }
}

public extension MessageSearchFilters {
  init(_ filters: [MessageSearchFilter]) {
    self.init()
    for filter in filters {
      switch filter {
        case let .from(userId, _): fromUserId = userId
        case let .chat(peer, _): self.peer = peer
        case let .kind(kind): self.kind = kind
        case let .since(date): since = date
        case let .before(date): before = date
      }
    }
  }
}

/// A filter being typed at the end of a query, such as `budget from:sa`.
public struct MessageSearchFilterInput: Sendable, Equatable {
  public let key: MessageSearchFilter.Key
  /// What follows the colon. Names can have spaces; the other values can't.
  public let value: String
  /// The query without the filter, ready to type on.
  public let text: String

  public init?(_ query: String) {
    let words = query.split(whereSeparator: \.isWhitespace)
    for (index, word) in words.enumerated().reversed() {
      guard let colon = word.firstIndex(of: ":"),
            let key = MessageSearchFilter.Key(rawValue: word[..<colon].lowercased())
      else { continue }
      // A space after the colon makes it ordinary text: `in: design`.
      guard word.index(after: colon) < word.endIndex || word.endIndex == query.endIndex else { continue }
      guard index == words.count - 1 || key == .from || key == .chat else { return nil }
      let before = query[..<word.startIndex].trimmingCharacters(in: .whitespaces)
      self.key = key
      value = query[query.index(after: colon)...].trimmingCharacters(in: .whitespaces)
      text = before.isEmpty ? "" : before + " "
      return
    }
    return nil
  }

  /// Takes out the filters that are typed in full, each with the space that ends it, such as
  /// `after:2026-12-01 ` and `has:files `.
  public static func takeCompleted(from query: inout String, calendar: Calendar = .current) -> [MessageSearchFilter] {
    var filters: [MessageSearchFilter] = []
    var text = ""
    var rest = query.startIndex
    for word in query.split(whereSeparator: \.isWhitespace) where word.endIndex < query.endIndex {
      guard let filter = MessageSearchFilter(typed: word, calendar: calendar) else { continue }
      filters.append(filter)
      text += query[rest ..< word.startIndex]
      rest = query.index(after: word.endIndex)
    }
    if !filters.isEmpty { query = text + query[rest...] }
    return filters
  }

  /// The day written as `2026-12-01`, at its start.
  public static func day(_ value: String, calendar: Calendar = .current) -> Date? {
    let parts = value.split(separator: "-", omittingEmptySubsequences: false)
    guard parts.count == 3, parts[0].count == 4, let year = Int(parts[0]), let month = Int(parts[1]),
          let day = Int(parts[2])
    else { return nil }
    var gregorian = Calendar(identifier: .gregorian)
    gregorian.timeZone = calendar.timeZone
    let components = DateComponents(calendar: gregorian, year: year, month: month, day: day)
    guard components.isValidDate else { return nil }
    return components.date
  }
}
