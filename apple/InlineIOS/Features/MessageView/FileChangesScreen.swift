import InlineKit
import InlineUI
import SwiftUI

/// The files an agent changed, full screen, opened from one of the diffs in its message.
struct FileChangesScreen: View {
  @Environment(\.dismiss) private var dismiss
  @State private var target: Int?
  private let changes: MessageFileChanges
  private static weak var shown: UIViewController?

  private init(_ changes: MessageFileChanges, target: Int) {
    self.changes = changes
    _target = State(initialValue: target)
  }

  static func present(_ id: Int, in message: Message, from view: UIView) {
    guard let content = message.blockContent,
          let changes = MessageFileChanges(around: id, in: content, text: message.text ?? "")
    else { return }
    let controller = UIHostingController(rootView: FileChangesScreen(changes, target: id))
    controller.modalPresentationStyle = .fullScreen
    var presenter = view.window?.rootViewController
    while let presented = presenter?.presentedViewController, !presented.isBeingDismissed {
      presenter = presented
    }
    presenter?.present(controller, animated: true)
    shown = controller
  }

  /// Sign-out: another account's files don't stay on screen.
  static func closeIfOpen() {
    shown?.presentingViewController?.dismiss(animated: false)
  }

  var body: some View {
    NavigationStack {
      FileChangesView(changes, target: $target)
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
          ToolbarItem(placement: .cancellationAction) {
            Button("Close", systemImage: "xmark") { dismiss() }
          }
          ToolbarItem(placement: .principal) {
            VStack(spacing: 0) {
              Text(FileChangesView.title(changes))
                .font(.headline)
              FileChangeCounts(changes.additions, changes.deletions)
                .font(.caption.weight(.medium))
            }
            .accessibilityElement(children: .combine)
            .accessibilityAddTraits(.isHeader)
          }
        }
    }
  }
}
