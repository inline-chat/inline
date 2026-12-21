import AppKit
import InlineKit

/// The grey argument placeholder after a slash command that takes one: `/queue ▏instruction`.
///
/// It lives inside the text view, so it scrolls with the text, and only shows while the caret sits
/// at the end of a command with nothing typed after it. When Return is pressed on a command that
/// needs its argument, the same spot says so in red until the text changes.
@MainActor
final class ComposeCommandArgsHintView {
  private let label: NSTextField = {
    let label = NSTextField(labelWithString: "")
    label.lineBreakMode = .byTruncatingTail
    label.maximumNumberOfLines = 1
    label.cell?.usesSingleLineMode = true
    label.isHidden = true
    return label
  }()

  private var flagged: (hint: ComposeCommandArgsHint, text: String)?

  var isShowing: Bool { !label.isHidden }

  /// Shows `hint` after the text in `textView`, or hides it for `nil`.
  func update(hint: ComposeCommandArgsHint?, in textView: NSTextView) {
    if let flagged, flagged.text != textView.string {
      self.flagged = nil
    }
    let isFlagged = flagged != nil
    guard let shown = flagged?.hint ?? hint, Self.caretIsAtEnd(of: textView) else {
      hide()
      return
    }

    if label.superview !== textView {
      label.removeFromSuperview()
      textView.addSubview(label)
    }
    let font = textView.font ?? ComposeTextEditor.font
    label.font = font
    label.textColor = isFlagged ? .systemRed : .placeholderTextColor
    label.stringValue = isFlagged ? String(localized: "\(shown.placeholder) required") : shown.placeholder
    label.setAccessibilityLabel(
      isFlagged ? String(localized: "\(shown.placeholder) is required") : String(localized: "Command argument: \(shown.placeholder)")
    )

    guard position(in: textView, font: font) else {
      hide()
      return
    }
    label.isHidden = false
  }

  /// Marks the hint as missing until the text changes: Return on `/queue` with nothing after it.
  func flagMissing(_ hint: ComposeCommandArgsHint, in textView: NSTextView) {
    flagged = (hint, textView.string)
    update(hint: hint, in: textView)
    NSAccessibility.post(
      element: textView,
      notification: .announcementRequested,
      userInfo: [.announcement: "\(hint.placeholder) is required", .priority: NSAccessibilityPriorityLevel.high.rawValue]
    )
  }

  func hide() {
    label.isHidden = true
  }

  private func position(in textView: NSTextView, font: NSFont) -> Bool {
    guard let window = textView.window else { return false }
    let length = (textView.string as NSString).length
    let screenRect = textView.firstRect(forCharacterRange: NSRange(location: length, length: 0), actualRange: nil)
    guard screenRect != .zero, screenRect.origin.x.isFinite else { return false }
    let caret = textView.convert(window.convertFromScreen(screenRect), from: nil)

    // Typed `/queue` with no space yet: leave one space's width so the hint doesn't touch the name.
    let endsWithSpace = textView.string.last?.isWhitespace == true
    let gap = endsWithSpace ? 1 : (" " as NSString).size(withAttributes: [.font: font]).width
    let x = caret.minX + gap
    let trailing = textView.bounds.width - textView.textContainerInset.width - 4
    let width = min(label.intrinsicContentSize.width, trailing - x)
    guard width >= 24 else { return false }

    let height = label.intrinsicContentSize.height
    label.frame = NSRect(x: x, y: caret.midY - height / 2, width: width, height: height).integral
    return true
  }

  private static func caretIsAtEnd(of textView: NSTextView) -> Bool {
    let selection = textView.selectedRange()
    return selection.length == 0 &&
      selection.location == (textView.string as NSString).length &&
      !textView.hasMarkedText()
  }
}
