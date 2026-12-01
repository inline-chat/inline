import Foundation

/// The chats and people placed widgets are set to show, as the widget extension records them
/// when it builds a timeline. The app keeps these in the widget snapshot even when they fall
/// outside its recency limits, so a chosen chat or person never drops out of a widget.
public struct WidgetPicks: Codable, Equatable, Sendable {
  static let kind = "widget-picks"
  /// Widgets removed since stay listed until newer picks push them out; each costs one row.
  public static let maximumCount = 32

  /// `WidgetChat.key` values, newest first.
  public var chatKeys: [String]
  /// Chosen people's user IDs, newest first.
  public var userIDs: [Int64]

  public init(chatKeys: [String] = [], userIDs: [Int64] = []) {
    self.chatKeys = chatKeys
    self.userIDs = userIDs
  }

  /// Adds picks not listed yet, newest first. Returns false when all were already listed, so
  /// timelines that only repeat their configuration don't rewrite the file.
  @discardableResult
  public mutating func record(chatKeys newChatKeys: [String], userIDs newUserIDs: [Int64]) -> Bool {
    let before = self
    chatKeys = Self.merging(newChatKeys, into: chatKeys)
    userIDs = Self.merging(newUserIDs, into: userIDs)
    return self != before
  }

  private static func merging<Value: Hashable>(_ new: [Value], into old: [Value]) -> [Value] {
    let listed = Set(old)
    let added = new.filter { !listed.contains($0) }
    guard !added.isEmpty else { return old }
    var seen = Set<Value>()
    return Array((added + old).filter { seen.insert($0).inserted }.prefix(maximumCount))
  }
}

public extension SharedSnapshotStore {
  func readWidgetPicks() -> WidgetPicks {
    guard let data = try? Data(contentsOf: fileURL(kind: WidgetPicks.kind)),
          let picks = try? JSONDecoder().decode(WidgetPicks.self, from: data)
    else { return WidgetPicks() }
    return picks
  }

  /// For the widget extension. Returns true when the file changed.
  @discardableResult
  func recordWidgetPicks(chatKeys: [String] = [], userIDs: [Int64] = []) throws -> Bool {
    var picks = readWidgetPicks()
    guard picks.record(chatKeys: chatKeys, userIDs: userIDs) else { return false }
    let url = fileURL(kind: WidgetPicks.kind)
    try FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
    try JSONEncoder().encode(picks).write(to: url, options: Self.writingOptions)
    return true
  }

  func removeWidgetPicks() throws {
    try remove(kind: WidgetPicks.kind)
  }
}

/// Which chats the widget snapshot keeps. The Recent list needs the most recent ones; every other
/// list and the Chat widget need their own rows, which may be far down the activity order.
public enum WidgetSnapshotRetention {
  public struct Candidate: Sendable {
    public var key: String
    public var spaceID: Int64?
    public var isDirectMessage: Bool
    public var isPinned: Bool
    public var isUnread: Bool

    public init(key: String, spaceID: Int64?, isDirectMessage: Bool, isPinned: Bool, isUnread: Bool) {
      self.key = key
      self.spaceID = spaceID
      self.isDirectMessage = isDirectMessage
      self.isPinned = isPinned
      self.isUnread = isUnread
    }
  }

  /// Indices of `candidates`, given most recent first, that the snapshot keeps, in that order:
  /// the most recent chats, every pinned and picked chat, the most recent unread chats, and the
  /// first rows of the Direct Messages list and of each space.
  public static func keptIndices(of candidates: [Candidate], pickedChatKeys: Set<String>) -> [Int] {
    var unread = 0
    var directMessages = 0
    var perSpace: [Int64: Int] = [:]
    var kept: [Int] = []
    for (index, candidate) in candidates.enumerated() {
      var keep = index < WidgetChatsSnapshot.maximumChatCount
        || candidate.isPinned
        || pickedChatKeys.contains(candidate.key)
      if candidate.isUnread {
        keep = keep || unread < WidgetChatsSnapshot.maximumUnreadChatCount
        unread += 1
      }
      if candidate.isDirectMessage {
        keep = keep || directMessages < WidgetChatsSnapshot.rowsPerList
        directMessages += 1
      }
      if let spaceID = candidate.spaceID {
        let count = perSpace[spaceID, default: 0]
        keep = keep || count < WidgetChatsSnapshot.rowsPerList
        perSpace[spaceID] = count + 1
      }
      if keep { kept.append(index) }
    }
    return kept
  }
}
