import InlineKit
import UIKit

/// The grey argument placeholder after a slash command that takes one: `/queue ▏instruction`.
///
/// It lives inside the text view, so it scrolls with the text, and only shows while the caret sits
/// at the end of a command with nothing typed after it. When Send is tapped on a command that needs
/// its argument, the same spot says so in red until the text changes.
@MainActor
final class ComposeCommandArgsHintView {
  private let label: UILabel = {
    let label = UILabel()
    label.lineBreakMode = .byTruncatingTail
    label.numberOfLines = 1
    label.isHidden = true
    label.isUserInteractionEnabled = false
    return label
  }()

  private var flagged: (hint: ComposeCommandArgsHint, text: String)?

  /// Shows `hint` after the text in `textView`, or hides it for `nil`.
  func update(hint: ComposeCommandArgsHint?, in textView: UITextView) {
    let text = textView.text ?? ""
    if let flagged, flagged.text != text {
      self.flagged = nil
    }
    let isFlagged = flagged != nil
    guard let shown = flagged?.hint ?? hint, Self.caretIsAtEnd(of: textView) else {
      label.isHidden = true
      return
    }

    if label.superview !== textView {
      label.removeFromSuperview()
      textView.addSubview(label)
    }
    let font = textView.font ?? .preferredFont(forTextStyle: .body)
    label.font = font
    label.textColor = isFlagged ? .systemRed : .placeholderText
    label.text = isFlagged ? String(localized: "\(shown.placeholder) required") : shown.placeholder
    label.accessibilityLabel = isFlagged ? String(localized: "\(shown.placeholder) is required") : String(localized: "Command argument: \(shown.placeholder)")

    let caret = textView.caretRect(for: textView.endOfDocument)
    guard caret.origin.x.isFinite, !caret.isNull else {
      label.isHidden = true
      return
    }
    // Typed `/queue` with no space yet: leave one space's width so the hint doesn't touch the name.
    let gap = text.last?.isWhitespace == true ? 1 : (" " as NSString).size(withAttributes: [.font: font]).width
    let x = caret.maxX + gap
    let trailing = textView.bounds.width - textView.textContainerInset.right - 4
    let size = label.intrinsicContentSize
    let width = min(size.width, trailing - x)
    guard width >= 24 else {
      label.isHidden = true
      return
    }
    label.frame = CGRect(x: x, y: caret.midY - size.height / 2, width: width, height: size.height).integral
    label.isHidden = false
  }

  /// Marks the hint as missing until the text changes: Send on `/queue` with nothing after it.
  func flagMissing(_ hint: ComposeCommandArgsHint, in textView: UITextView) {
    flagged = (hint, textView.text ?? "")
    update(hint: hint, in: textView)
    UINotificationFeedbackGenerator().notificationOccurred(.warning)
    UIAccessibility.post(notification: .announcement, argument: "\(hint.placeholder) is required")
  }

  private static func caretIsAtEnd(of textView: UITextView) -> Bool {
    let selection = textView.selectedRange
    return selection.length == 0 &&
      selection.location == (textView.text as NSString? ?? "").length &&
      textView.markedTextRange == nil
  }
}
