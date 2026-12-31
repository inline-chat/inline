import InlineKit
import InlineProtocol
import SwiftUI

/// Every file an agent's message says it changed, line by line, one file under the other. Reading
/// only. Lines wrap, so nothing is hidden at the side of a phone.
public struct FileChangesView: View {
  private let changes: MessageFileChanges
  @Binding private var target: Int?

  /// `target` is the file to show. The view scrolls there when it appears and whenever it is set.
  public init(_ changes: MessageFileChanges, target: Binding<Int?>) {
    self.changes = changes
    _target = target
  }

  public var body: some View {
    ScrollViewReader { proxy in
      ScrollView {
        LazyVStack(alignment: .leading, spacing: 0, pinnedViews: .sectionHeaders) {
          ForEach(changes.files) { file in
            Section {
              FileLines(file: file)
              Color.clear.frame(height: 16)
            } header: {
              FileHeader(file: file)
                .id(file.id)
            }
          }
        }
      }
      .onAppear {
        let first = target
        show(first, proxy)
        // A new screen has no layout yet, so there is nothing to scroll until the next turn.
        DispatchQueue.main.async { show(first, proxy) }
      }
      .onChange(of: target) { _, id in show(id, proxy) }
    }
    // Code reads left to right in every language.
    .environment(\.layoutDirection, .leftToRight)
  }

  private func show(_ id: Int?, _ proxy: ScrollViewProxy) {
    guard let id else { return }
    proxy.scrollTo(id, anchor: .top)
    target = nil
  }

  /// "4 files changed"
  public static func title(_ changes: MessageFileChanges) -> String {
    changes.fileCount == 1
      ? String(localized: "1 file changed")
      : String(localized: "\(changes.fileCount) files changed")
  }

}

/// "+61 −12" in green and red. A side without lines is left out.
public struct FileChangeCounts: View {
  private let additions: Int?
  private let deletions: Int?

  public init(_ additions: Int?, _ deletions: Int?) {
    self.additions = additions == 0 ? nil : additions
    self.deletions = deletions == 0 ? nil : deletions
  }

  public var body: some View {
    HStack(spacing: 4) {
      if let additions { Text(verbatim: "+\(additions)").foregroundStyle(.green) }
      if let deletions { Text(verbatim: "−\(deletions)").foregroundStyle(.red) }
    }
    .monospacedDigit()
    .lineLimit(1)
    .fixedSize()
  }
}

private struct FileHeader: View {
  let file: MessageFileChanges.File

  var body: some View {
    HStack(spacing: 8) {
      Text(verbatim: file.previousPath.map { "\($0) → \(file.path)" } ?? file.path)
        .font(.system(.footnote, design: .monospaced, weight: .semibold))
        .lineLimit(1)
        .truncationMode(.middle)
        .frame(maxWidth: .infinity, alignment: .leading)
      FileChangeCounts(file.additions, file.deletions)
        .font(.footnote.weight(.medium))
    }
    .padding(.horizontal, 12)
    .padding(.vertical, 9)
    .background(.bar)
    .overlay(alignment: .bottom) { Divider() }
    .accessibilityElement(children: .combine)
    .accessibilityAddTraits(.isHeader)
    .contextMenu {
      Button("Copy Path", systemImage: "doc.on.doc") { copy(file.path) }
      if !file.diff.isEmpty {
        Button("Copy Changes", systemImage: "plus.forwardslash.minus") { copy(file.diff) }
      }
    }
  }

  private func copy(_ text: String) {
    #if os(macOS)
    NSPasteboard.general.clearContents()
    NSPasteboard.general.setString(text, forType: .string)
    #else
    UIPasteboard.general.string = text
    #endif
  }
}

private struct FileLines: View {
  let file: MessageFileChanges.File

  var body: some View {
    let digits = file.lines.compactMap(\.number).max().map { String($0).count } ?? 0
    // One row each, so a long file only builds the lines on screen.
    ForEach(file.lines) { line in
      LineRow(line: line, digits: digits)
    }
    if let note {
      Text(note)
        .font(.footnote)
        .foregroundStyle(.secondary)
        .padding(.horizontal, 12)
        .padding(.vertical, 10)
    }
  }

  private var note: String? {
    if file.lines.isEmpty { return String(localized: "The message has only this file’s name.") }
    return file.isShortened ? String(localized: "The message has only a part of this change.") : nil
  }
}

private struct LineRow: View {
  let line: MessageFileChanges.Line
  /// Digits of the file's longest line number.
  let digits: Int

  var body: some View {
    HStack(alignment: .firstTextBaseline, spacing: 0) {
      if digits > 0 {
        // A hidden longest number sizes the column at every text size.
        Text(verbatim: String(repeating: "0", count: digits))
          .hidden()
          .overlay(alignment: .trailing) {
            Text(verbatim: line.number.map(String.init) ?? "")
              .fixedSize()
          }
          .foregroundStyle(.secondary)
          .padding(.trailing, 8)
      }
      Text(verbatim: mark)
        .foregroundStyle(line.kind == .context ? .secondary : .primary)
        .padding(.trailing, 6)
      // An empty text has no baseline to sit on.
      Text(verbatim: line.text.isEmpty ? (line.kind == .gap ? "⋯" : " ") : line.text)
        .foregroundStyle(line.kind == .gap ? .secondary : .primary)
        .textSelection(.enabled)
        .frame(maxWidth: .infinity, alignment: .leading)
    }
    .font(.system(.footnote, design: .monospaced))
    .padding(.horizontal, 12)
    .padding(.vertical, line.kind == .gap ? 5 : 1.5)
    .background(tint)
    .accessibilityElement(children: .ignore)
    .accessibilityLabel(spoken)
  }

  private var mark: String {
    switch line.kind {
    case .added: "+"
    case .removed: "−"
    case .context, .gap: " "
    }
  }

  private var tint: Color {
    switch line.kind {
    case .added: .green.opacity(0.14)
    case .removed: .red.opacity(0.14)
    case .gap: .primary.opacity(0.04)
    case .context: .clear
    }
  }

  private var spoken: String {
    let text = line.text.isEmpty ? String(localized: "blank") : line.text
    return switch line.kind {
    case .added: String(localized: "Added: \(text)")
    case .removed: String(localized: "Removed: \(text)")
    case .context: text
    case .gap: String(localized: "Unchanged lines left out")
    }
  }
}
