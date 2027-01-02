import InlineKit
import Logger
import TextProcessing
import UIKit

// MARK: - UITextViewDelegate

extension ComposeView: UITextViewDelegate {
  private static let log = Log.scoped("ComposeView.UITextViewDelegate")

  func textView(
    _ textView: UITextView,
    editMenuForTextIn range: NSRange,
    suggestedActions: [UIMenuElement]
  ) -> UIMenu? {
    guard let composeTextView = textView as? ComposeTextView, textView.isEditable else { return nil }
    return UIMenu(children: suggestedActions + [composeTextView.inlineStyleMenu()])
  }

  func textViewDidBeginEditing(_ textView: UITextView) {
    _ = autocompleteManager?.handleTextChange(in: textView)
  }

  func textViewDidChange(_ textView: UITextView) {
    // Prevent mention style leakage to new text
    textView.updateTypingAttributesIfNeeded()

    // processBoldTextIfNeeded(in: textView)

    let rawText = textView.text ?? ""
    let hasAttachmentReplacementCharacter = rawText.contains("\u{FFFC}") ||
      (textView.attributedText?.string.contains("\u{FFFC}") == true)
    let textWithoutAttachmentMarkers = rawText.replacingOccurrences(of: "\u{FFFC}", with: "")
    let isEmpty = textWithoutAttachmentMarkers.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty

    // Height Management
    // Text attachment replacement chars are transient during drag/drop and should not resize compose.
    if !hasAttachmentReplacementCharacter {
      UIView.animate(withDuration: 0.1) { self.updateHeight() }
    }

    // Placeholder Visibility & Attachment Checks
    (textView as? ComposeTextView)?.showPlaceholder(isEmpty)
    suggestionTextDidChange(isEmpty: isEmpty)
    updateSendButtonVisibility()
    updateAgentDraftTarget()

    if isEmpty {
      clearDraft()
      stopDraftSaveTimer()
      if let peerId {
        Task {
          await ComposeActions.shared.stoppedTyping(for: peerId)
        }
      }
    } else if !isEmpty {
      if let peerId {
        Task {
          await ComposeActions.shared.startedTyping(for: peerId)
        }
      }
      startDraftSaveTimer()
    }

    _ = autocompleteManager?.handleTextChange(in: textView)
  }

  func textView(_ textView: UITextView, shouldChangeTextIn range: NSRange, replacementText text: String) -> Bool {
    if text.contains("￼") {
      // Keep the fallback used by keyboard-provided stickers. Attachment processing
      // consumes the replacement character synchronously, so the normal change
      // notification and this queued check cannot import the same item twice.
      DispatchQueue.main.async(qos: .userInitiated) { [weak self] in
        self?.textView.textDidChange()
      }
    }

    autocompleteManager?.handleIncomingText(text)

    // Semantic entities are atomic. Any edit through their interior turns them back into
    // plain text before UIKit applies the edit, so a changed label can never retain identity.
    _ = autocompleteManager?.prepareSemanticEntitiesForEdit(in: textView, changeRange: range)

    // Auto-pick an exact mention match when typing space/punctuation at the end of a single result.
    if autocompleteManager?.handleAutoPickIfNeeded(
      in: textView,
      changeRange: range,
      replacementText: text
    ) == true {
      return false
    }

    let threadLinkRanges = ComposeThreadLinkEditing.affectedThreadLinkRanges(
      in: textView.attributedText ?? NSAttributedString(),
      changeRange: range
    )
    if !threadLinkRanges.isEmpty {
      textView.textStorage.beginEditing()
      ComposeThreadLinkEditing.stripThreadLinks(
        in: textView.textStorage,
        ranges: threadLinkRanges,
        textColor: UIColor.label
      )
      textView.textStorage.endEditing()
      textView.resetTypingAttributesToDefault()
    }

    draftManager.invalidateLoadedEntities(overlapping: range)
    (textView as? ComposeTextView)?.willChangePastedLinks(in: range, replacement: text)

    return true
  }

  func textViewDidChangeSelection(_ textView: UITextView) {
    guard !isCommittingKeyboardInput else { return }
    // Reset typing attributes when cursor moves to prevent style leakage
    textView.updateTypingAttributesIfNeeded()

    _ = autocompleteManager?.handleTextChange(in: textView)
  }

  func textViewDidEndEditing(_ textView: UITextView) {
    autocompleteManager?.dismissCompletion()
    showSystemKeyboard()
    updateStickerSuggestions()
  }

  // MARK: - Bold Text Processing

  private func processBoldTextIfNeeded(in textView: UITextView) {
    guard let attributedText = textView.attributedText else { return }

    let originalText = attributedText.string
    let originalCursorPosition = textView.selectedRange.location

    // Process **bold** patterns - for now keep existing logic until we have bold pattern processing in ProcessEntities
    let processedAttributedText = AttributedStringHelpers.processBoldText(in: attributedText)

    // Only update if processing changed the text
    if !processedAttributedText.isEqual(to: attributedText) {
      let selectedRange = textView.selectedRange

      // Calculate new cursor position after processing
      let newCursorPosition = calculateNewCursorPosition(
        originalText: originalText,
        processedText: processedAttributedText.string,
        originalCursor: selectedRange.location
      )

      // Update the text view
      textView.attributedText = processedAttributedText
      textView.selectedRange = NSRange(location: newCursorPosition, length: 0)

      // Reset text view state after bold pattern processing
      resetTextViewState()
    }
  }

  private func calculateNewCursorPosition(originalText: String, processedText: String, originalCursor: Int) -> Int {
    // For **text** -> text transformation, cursor position needs adjustment
    // Count how many complete ** pairs were processed before the cursor position

    let textBeforeCursor = String(originalText.prefix(originalCursor))

    // Find all ** patterns that were completed before the cursor
    let pattern = #"\*\*([^*]+?)\*\*"#
    guard let regex = try? NSRegularExpression(pattern: pattern, options: []) else {
      return originalCursor
    }

    let matches = regex.matches(
      in: textBeforeCursor,
      options: [],
      range: NSRange(location: 0, length: textBeforeCursor.count)
    )

    // Each complete ** pattern removes 4 characters (** at start and end)
    let removedCharacters = matches.count * 4

    let newPosition = max(0, originalCursor - removedCharacters)

    Self.log.trace(
      "Cursor calculation: original=\(originalCursor), matches=\(matches.count), removed=\(removedCharacters), new=\(newPosition)"
    )

    return newPosition
  }
}
