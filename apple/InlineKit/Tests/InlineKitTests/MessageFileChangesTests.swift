import Foundation
import InlineProtocol
import Testing

@testable import InlineKit

@Suite("Message file changes")
struct MessageFileChangesTests {
  private typealias Line = MessageFileChanges.Line

  private func shown(_ diff: String) -> [String] {
    MessageFileChanges.lines(of: diff, file: 0).map { line in
      let mark = switch line.kind {
      case .context: " "
      case .added: "+"
      case .removed: "-"
      case .gap: "~"
      }
      return "\(line.number.map(String.init) ?? "")\(mark)\(line.text)"
    }
  }

  @Test("lines carry the new file's numbers, and a gap stands between hunks")
  func numbersLines() {
    let diff = """
    diff --git a/a.swift b/a.swift
    index 1..2 100644
    --- a/a.swift
    +++ b/a.swift
    @@ -10,3 +10,4 @@ func run() {
     one
    -two
    +2
    +two and a half
     three
    @@ -40 +41 @@
    -old
    +new
    \\ No newline at end of file
    """
    #expect(shown(diff) == [
      "10 one", "-two", "11+2", "12+two and a half", "13 three", "~", "-old", "41+new",
    ])
  }

  @Test("a removed line that looks like a file's name stays")
  func keepsLinesThatLookLikeHeaders() {
    let diff = """
    --- a/q.sql
    +++ b/q.sql
    @@ -1,2 +1,2 @@
    --- a comment
    +++ i
     select 1
    """
    #expect(shown(diff) == ["--- a comment", "1+++ i", "2 select 1"])
  }

  @Test("a new file without hunks has no numbers, and keeps its first lines")
  func withoutHunks() {
    #expect(shown("+++ title\n+text\n") == ["+++ title", "+text"])
    #expect(shown("--- gone\n-text") == ["--- gone", "-text"])
  }

  @Test("two edits of one file, blank lines, and an end the sender kept")
  func joinedEdits() {
    let diff = "@@ -1,2 +1,2 @@\n-a\n+b\n\n@@ -1,1 +1,1 @@\n-b\n+c"
    #expect(shown(diff) == ["-a", "1+b", "2 ", "~", "-b", "1+c"])
    #expect(shown("… +12 lines\n+end") == ["~… +12 lines", "+end"])
    #expect(shown("") == [])
  }

  // MARK: Finding them in a message

  /// Builds the text as blocks are added, so ranges always match it.
  private final class Draft {
    var text = ""

    func span(_ string: String) -> BlockText {
      let offset = (text as NSString).length
      text += string + "\n"
      return .with {
        $0.offset = Int64(offset)
        $0.length = Int64((string as NSString).length)
      }
    }

    func diff(_ path: String, _ body: String?, _ counts: (UInt32, UInt32)? = nil, cut: Bool = false) -> Block {
      .with { block in
        block.diff = .with { diff in
          diff.path = span(path)
          if let body { diff.text = span(body) }
          if let counts { (diff.additions, diff.deletions) = counts }
          if cut { diff.truncated = true }
          diff.change = .modified
        }
      }
    }

    func row(_ title: String, _ children: [Block]) -> Block {
      .with { block in
        block.disclosure = .with {
          $0.summary = span(title)
          $0.children = children
        }
      }
    }
  }

  @Test("a tapped file opens with the others of its row, not with the rest of the message")
  func sameRow() throws {
    let draft = Draft()
    let step = draft.row("Worked for 2m 👀", [draft.row("Edit z.swift", [draft.diff("z.swift", "+z", (1, 0))])])
    let row = draft.row("Edited 3 files", [
      draft.diff("a.swift", "@@ -1 +1 @@\n-é\n+e", (1, 1)),
      draft.diff("b.swift", "+b", (9, 0), cut: true),
      draft.diff("c.swift", nil),
    ])
    let content = BlockContent.with { $0.blocks = [step, row] }
    let id = Int(row.disclosure.children[1].diff.path.offset)
    let changes = try #require(MessageFileChanges(around: id, in: content, text: draft.text))
    #expect(changes.files.map(\.path) == ["a.swift", "b.swift", "c.swift"])
    #expect(changes.files[1].id == id)
    #expect(changes.files.map(\.isShortened) == [false, true, false])
    #expect(changes.files[0].lines.map(\.text) == ["é", "e"])
    #expect(changes.files[2].lines.isEmpty)
    #expect(changes.additions == 10)
    let lines = changes.files.flatMap(\.lines)
    #expect(Set(lines.map(\.id)).count == lines.count)
    #expect(changes.deletions == 1)

    let inner = Int(step.disclosure.children[0].disclosure.children[0].diff.path.offset)
    #expect(MessageFileChanges(around: inner, in: content, text: draft.text)?.files.map(\.path) == ["z.swift"])
    #expect(MessageFileChanges(around: id + 1, in: content, text: draft.text) == nil)
    // Ranges that don't fit the text, such as after a translation, open nothing.
    #expect(MessageFileChanges(around: id, in: content, text: "short") == nil)
  }

  @Test("a file edited twice counts once")
  func countsFilesOnce() throws {
    let draft = Draft()
    let steps = draft.row("Worked for 9s", [draft.diff("a.swift", "+1", (1, 0)), draft.diff("a.swift", "+2", (1, 0))])
    let content = BlockContent.with { $0.blocks = [steps] }
    let id = Int(steps.disclosure.children[0].diff.path.offset)
    let changes = try #require(MessageFileChanges(around: id, in: content, text: draft.text))
    #expect(changes.files.count == 2)
    #expect(changes.fileCount == 1)
  }
}
