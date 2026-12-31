import AppKit
import InlineKit
import InlineUI
import SwiftUI

/// The files an agent changed, in a window of their own, opened from one of the diffs in its
/// message. One window: another message's files take the place of these.
@MainActor
final class FileChangesWindowController: NSWindowController {
  private static var shared: FileChangesWindowController?

  static func show(_ id: Int, in message: InlineKit.Message) {
    guard let content = message.blockContent,
          let changes = MessageFileChanges(around: id, in: content, text: message.text ?? "")
    else { return }
    let controller = shared ?? FileChangesWindowController()
    shared = controller
    controller.show(changes, target: id)
  }

  static func closeIfOpen() {
    shared?.close()
    shared = nil
  }

  private init() {
    let window = NSWindow(
      contentRect: NSRect(x: 0, y: 0, width: 960, height: 680),
      styleMask: [.titled, .closable, .resizable, .miniaturizable, .fullSizeContentView],
      backing: .buffered,
      defer: false
    )
    super.init(window: window)
    window.isReleasedWhenClosed = false
    window.tabbingMode = .disallowed
    window.contentMinSize = NSSize(width: 480, height: 320)
    window.collectionBehavior.insert(.fullScreenPrimary)
    window.center()
    window.setFrameAutosaveName("InlineFileChangesWindow")
  }

  @available(*, unavailable)
  required init?(coder: NSCoder) {
    fatalError("init(coder:) has not been implemented")
  }

  private func show(_ changes: MessageFileChanges, target: Int) {
    guard let window else { return }
    let frame = window.frame
    let hosting = NSHostingController(rootView: FileChangesWindowView(changes, target: target))
    hosting.sizingOptions = []
    window.contentViewController = hosting
    window.setFrame(frame, display: false)
    window.title = FileChangesView.title(changes)
    showWindow(nil)
    window.makeKeyAndOrderFront(nil)
  }
}

private struct FileChangesWindowView: View {
  @State private var target: Int?
  private let changes: MessageFileChanges

  init(_ changes: MessageFileChanges, target: Int) {
    self.changes = changes
    _target = State(initialValue: target)
  }

  var body: some View {
    if changes.files.count > 1 {
      NavigationSplitView {
        List(changes.files) { file in
          Button { target = file.id } label: {
            HStack(spacing: 6) {
              Text(verbatim: (file.path as NSString).lastPathComponent)
                .lineLimit(1)
                .truncationMode(.middle)
              Spacer(minLength: 0)
              FileChangeCounts(file.additions, file.deletions)
                .font(.caption)
            }
            .contentShape(.rect)
          }
          .buttonStyle(.plain)
          .help(file.path)
        }
        .navigationSplitViewColumnWidth(min: 180, ideal: 240, max: 400)
      } detail: {
        reader
      }
    } else {
      reader
    }
  }

  private var reader: some View {
    FileChangesView(changes, target: $target)
      .background(Color(nsColor: .textBackgroundColor))
  }
}
