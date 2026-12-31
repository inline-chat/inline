import Foundation
import InlineProtocol

/// The file changes a message holds, read line by line for a screen that shows them in full.
///
/// Everything comes from the message: a diff block names a file and holds its unified diff, or
/// the part of it that fit.
public struct MessageFileChanges: Hashable, Sendable {
  public struct File: Hashable, Sendable, Identifiable {
    /// Where the file's path starts in the message text (UTF-16), which no other file shares.
    public let id: Int
    public let path: String
    public let previousPath: String?
    public let change: BlockDiff.Change
    /// Counts of the whole change, also when `lines` holds only a part of it.
    public let additions: Int?
    public let deletions: Int?
    public let lines: [Line]
    /// Part of the change isn't in the message.
    public let isShortened: Bool
    /// The diff as the message has it.
    public let diff: String
  }

  public struct Line: Hashable, Sendable, Identifiable {
    public enum Kind: Hashable, Sendable {
      case context
      case added
      case removed
      /// Unchanged lines were left out here.
      case gap
    }

    /// Unique among all the files, so one list can hold every line.
    public struct ID: Hashable, Sendable {
      public let file: Int
      public let index: Int
    }

    public let id: ID
    public let kind: Kind
    /// The line's number in the new file. Removed lines have none, nor do lines of a diff that
    /// doesn't say where it starts.
    public let number: Int?
    public let text: String
  }

  public let files: [File]

  /// Files by path: one edited twice counts once.
  public var fileCount: Int { Set(files.map(\.path)).count }
  public var additions: Int? { Self.total(files.map(\.additions)) }
  public var deletions: Int? { Self.total(files.map(\.deletions)) }

  /// The changes shown together with the one whose path starts at `id`: all those in the same
  /// outermost block, in order. Nil when there is no such change.
  public init?(around id: Int, in content: BlockContent, text: String) {
    let source = text as NSString
    for block in content.blocks {
      var diffs: [BlockDiff] = []
      Self.collect(block, into: &diffs)
      guard diffs.contains(where: { Int($0.path.offset) == id }) else { continue }
      files = diffs.compactMap { Self.file($0, in: source) }
      if files.contains(where: { $0.id == id }) { return }
      return nil
    }
    return nil
  }

  private static func total(_ counts: [Int?]) -> Int? {
    let known = counts.compactMap(\.self)
    return known.isEmpty ? nil : known.reduce(0, +)
  }

  private static func collect(_ block: Block, into diffs: inout [BlockDiff]) {
    let children: [Block]
    switch block.kind {
    case let .diff(diff)?:
      diffs.append(diff)
      return
    case let .list(list)?: children = list.items.flatMap(\.children)
    case let .disclosure(disclosure)?: children = disclosure.children
    case let .quote(quote)?: children = quote.children
    case let .callout(callout)?: children = callout.children
    case let .planProposal(plan)?: children = plan.children
    case let .approval(approval)?: children = approval.children
    default: return
    }
    for child in children { collect(child, into: &diffs) }
  }

  private static func file(_ diff: BlockDiff, in text: NSString) -> File? {
    func string(_ range: BlockText) -> String? {
      let (offset, length) = (Int(range.offset), Int(range.length))
      guard offset >= 0, length > 0, offset <= text.length, length <= text.length - offset else { return nil }
      return text.substring(with: NSRange(location: offset, length: length))
    }
    guard let path = string(diff.path) else { return nil }
    let previous = diff.hasPreviousPath ? string(diff.previousPath) : nil
    let body = diff.hasText ? string(diff.text) ?? "" : ""
    return File(
      id: Int(diff.path.offset),
      path: path,
      previousPath: previous == path ? nil : previous,
      change: diff.change,
      additions: diff.hasAdditions ? Int(diff.additions) : nil,
      deletions: diff.hasDeletions ? Int(diff.deletions) : nil,
      lines: Self.lines(of: body, file: Int(diff.path.offset)),
      isShortened: diff.hasTruncated && diff.truncated,
      diff: body
    )
  }

  /// The lines of a unified diff, numbered from its hunk headers.
  static func lines(of diff: String, file: Int) -> [Line] {
    var result: [Line] = []
    /// The next line's number in the new file, once a hunk header named one.
    var next: Int?
    /// Lines the open hunk still has, before the change and after it.
    var left = (old: 0, new: 0)
    var source = diff.split(separator: "\n", omittingEmptySubsequences: false)
    if source.last?.isEmpty == true { source.removeLast() }
    let namesFiles = source.count > 1
      && (isFileHeader(source[0]) || source[0].hasPrefix("--- ") && source[1].hasPrefix("+++ "))

    func add(_ kind: Line.Kind, _ text: Substring, number: Int? = nil) {
      result.append(Line(id: .init(file: file, index: result.count), kind: kind, number: number, text: String(text)))
    }

    for (index, line) in source.enumerated() {
      if let hunk = hunk(line) {
        if !result.isEmpty { add(.gap, "") }
        next = hunk.start
        left = (hunk.old, hunk.new)
        continue
      }
      // Between hunks "--- a/file" names a file. Inside one it is a removed line.
      let isBetweenHunks = left.old <= 0 && left.new <= 0
      if isFileHeader(line)
        || namesFiles && isBetweenHunks && (line.hasPrefix("--- ") || line.hasPrefix("+++ "))
      {
        continue
      }
      switch line.first {
      case "+":
        add(.added, line.dropFirst(), number: next)
        next = next.map { $0 + 1 }
        left.new -= 1
      case "-":
        add(.removed, line.dropFirst())
        left.old -= 1
      case "\\":
        // "\ No newline at end of file"
        continue
      case "…" where index == 0:
        // The sender kept only the end and says how much it left out.
        add(.gap, line)
      default:
        add(.context, line.first == " " ? line.dropFirst() : line, number: next)
        next = next.map { $0 + 1 }
        left.old -= 1
        left.new -= 1
      }
    }
    return result
  }

  /// "@@ -12,7 +12,9 @@ func name()": the line it starts at in the new file, and how many lines it
  /// has before and after the change. A count left out is 1.
  private static func hunk(_ line: Substring) -> (start: Int, old: Int, new: Int)? {
    let parts = line.split(separator: " ", maxSplits: 4)
    guard parts.count >= 4, parts[0] == "@@", parts[1].hasPrefix("-"), parts[2].hasPrefix("+"),
          parts[3].hasPrefix("@@")
    else { return nil }
    func range(_ part: Substring) -> (start: Int, count: Int)? {
      let numbers = part.dropFirst().split(separator: ",")
      guard let start = numbers.first.flatMap({ Int($0) }) else { return nil }
      return (start, numbers.count > 1 ? Int(numbers[1]) ?? 1 : 1)
    }
    guard let old = range(parts[1]), let new = range(parts[2]) else { return nil }
    return (new.start, old.count, new.count)
  }

  /// Lines git and others write around hunks. A line of the file itself always starts with
  /// "+", "-" or a space.
  private static func isFileHeader(_ line: Substring) -> Bool {
    [
      "diff --git ", "index ", "Index: ", "======", "old mode ", "new mode ", "new file mode ",
      "deleted file mode ", "similarity index ", "rename from ", "rename to ",
    ].contains { line.hasPrefix($0) }
  }
}
