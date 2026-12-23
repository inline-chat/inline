import Foundation
import InlineKit
import Observation
import SwiftUI

/// Whether a chat's search shows its matches as a list or in the chat.
///
/// Like Telegram, typing shows the matches as message previews. While they show, moving through
/// them does not scroll the chat; hiding them jumps to the chosen match.
@MainActor
@Observable
public final class InChatSearchBarState {
  /// Increments to move focus back to the field (⌘F while search is open).
  public var focusRevision = 0

  public private(set) var showsResults = false

  /// Scrolls the chat to a match.
  @ObservationIgnored public var jump: ((InChatSearchSelection) -> Void)?
  @ObservationIgnored private var pending: InChatSearchSelection?

  public init() {}

  /// Shows the match now, or once the previews are hidden.
  public func show(_ selection: InChatSearchSelection) {
    if showsResults {
      pending = selection
    } else {
      pending = nil
      jump?(selection)
    }
  }

  /// A new query shows its previews; the old query's chosen match is dropped, not jumped to.
  public func queryChanged(isEmpty: Bool) {
    pending = nil
    showsResults = !isEmpty
  }

  /// Hiding the previews jumps to the match chosen while they showed.
  public func setShowsResults(_ shows: Bool) {
    guard shows != showsResults else { return }
    showsResults = shows
    guard !shows, let pending else { return }
    self.pending = nil
    jump?(pending)
  }
}

public enum InChatSearchSnippet {
  /// The snippet with each query word in primary color and semibold.
  public static func attributed(_ snippet: String, query: String) -> AttributedString {
    var result = AttributedString(snippet)
    for word in query.split(whereSeparator: \.isWhitespace) {
      var searchStart = result.startIndex
      while searchStart < result.endIndex,
            let range = result[searchStart...].range(of: String(word), options: [.caseInsensitive, .diacriticInsensitive])
      {
        result[range].foregroundColor = .primary
        result[range].inlinePresentationIntent = .stronglyEmphasized
        searchStart = range.upperBound
      }
    }
    return result
  }
}

public enum InChatSearchDate {
  public static func format(_ date: Date) -> String {
    let calendar = Calendar.current
    if calendar.isDateInToday(date) {
      return date.formatted(date: .omitted, time: .shortened)
    }
    if calendar.isDate(date, equalTo: .now, toGranularity: .year) {
      return date.formatted(.dateTime.month(.abbreviated).day())
    }
    return date.formatted(date: .numeric, time: .omitted)
  }
}
