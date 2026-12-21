import AppKit
import InlineKit
import InlineMacUI
import InlineProtocol
import TextProcessing

protocol ComposeTextViewDelegate: NSTextViewDelegate {
  func textViewDidPressReturn(_ textView: NSTextView) -> Bool
  func textViewDidPressOptionReturn(_ textView: NSTextView) -> Bool
  func textViewDidPressCommandReturn(_ textView: NSTextView) -> Bool
  func textViewDidPressArrowUp(_ textView: NSTextView, event: NSEvent) -> Bool
  func textViewDidPressArrowDown(_ textView: NSTextView, event: NSEvent) -> Bool
  func textViewDidPressArrowLeft(_ textView: NSTextView, event: NSEvent) -> Bool
  func textViewDidPressArrowRight(_ textView: NSTextView, event: NSEvent) -> Bool
  func textViewDidPressCompletionNavigation(_ textView: NSTextView, isForward: Bool) -> Bool
  func textViewDidPressTab(_ textView: NSTextView) -> Bool
  func textViewDidPressEscape(_ textView: NSTextView) -> Bool
  func textViewDidChangeFormatting(_ textView: NSTextView)
  // Add new delegate method for image paste
  func textView(_ textView: NSTextView, didReceiveImage image: NSImage, url: URL?)
  func textView(_ textView: NSTextView, didReceiveFile url: URL)
  func textView(_ textView: NSTextView, didReceiveVideo url: URL)
  func textView(_ textView: NSTextView, didReceiveAnimatedImage url: URL)
  func textView(_ textView: NSTextView, didFailToPasteAttachment failure: PasteboardAttachmentFailure)
  // Mention handling
  func textView(_ textView: NSTextView, didDetectMentionWith query: String, at location: Int)
  func textViewDidCancelMention(_ textView: NSTextView)
  // Focus handling
  func textViewDidGainFocus(_ textView: NSTextView)
  func textViewDidLoseFocus(_ textView: NSTextView)
}

extension ComposeTextViewDelegate {
  func textViewDidPressOptionReturn(_ textView: NSTextView) -> Bool {
    false
  }
}

class ComposeNSTextView: NSTextView {
  private var isStrippingEmailLinks = false
  private var isHandlingKeyDown = false
  private let boldUndoActionName = "Bold"
  private let italicUndoActionName = "Italic"
  private let inlineCodeUndoActionName = "Inline Code"
  private let linkUndoActionName = "Make Link"
  var smartLinkPeer: InlineKit.Peer? {
    didSet { if oldValue != smartLinkPeer { resetPastedLinks() } }
  }
  var smartLinkEscapeAvailabilityDidChange: ((Bool) -> Void)?
  private lazy var pastedLinkSession = ComposePastedLinkSession(
    snapshot: { [weak self] in
      guard let self else { return nil }
      return (NSAttributedString(attributedString: attributedString()), selectedRange())
    },
    replace: { [weak self] range, replacement, selection, action in
      self?.replacePastedLink(range: range, replacement: replacement, selection: selection, action: action) ?? false
    },
    availabilityChanged: { [weak self] in self?.smartLinkEscapeAvailabilityDidChange?($0) }
  )

  override func viewDidMoveToWindow() {
    super.viewDidMoveToWindow()
    if window == nil { resetPastedLinks() }
  }

  /// Return, keypad Enter, Tab and Escape commit or cancel an input method's marked text (Japanese, Chinese,
  /// Korean). They must reach the input context instead of the compose shortcuts, or Return sends half-typed text.
  private static let markedTextCommitKeyCodes: Set<UInt16> = [36, 76, 48, 53]

  /// The Return/Tab/Escape event handed to the input method while it had marked text.
  private var inputMethodKeyEvent: NSEvent?

  override func keyDown(with event: NSEvent) {
    if hasMarkedText(), Self.markedTextCommitKeyCodes.contains(event.keyCode) {
      inputMethodKeyEvent = event
      defer { inputMethodKeyEvent = nil }
      super.keyDown(with: event)
      return
    }

    let modifiers = event.modifierFlags.intersection(.deviceIndependentFlagsMask)
    if modifiers == [.command], event.charactersIgnoringModifiers?.lowercased() == "b" {
      toggleBold(self)
      return
    }
    if modifiers == [.command], event.charactersIgnoringModifiers?.lowercased() == "i" {
      toggleItalic(self)
      return
    }
    if modifiers == [.command], event.charactersIgnoringModifiers?.lowercased() == "u" {
      toggleUnderline(self)
      return
    }
    if modifiers == [.command, .shift], event.charactersIgnoringModifiers?.lowercased() == "c" {
      toggleInlineCode(self)
      return
    }

    // Handle return key
    if event.keyCode == 36, handleReturnKey(event) {
      return
    }

    // Ctrl-N / Ctrl-P move through an open mention, command or autocomplete menu; with no menu
    // open they keep their text-editing meaning (next / previous line).
    if let isForward = Self.completionNavigationDirection(for: event),
       let delegate = delegate as? ComposeTextViewDelegate,
       delegate.textViewDidPressCompletionNavigation(self, isForward: isForward)
    {
      return
    }

    // Handle arrow up key
    if event.keyCode == 126 {
      if let delegate = delegate as? ComposeTextViewDelegate {
        if delegate.textViewDidPressArrowUp(self, event: event) {
          return
        }
      }
    }

    // Handle arrow down key
    if event.keyCode == 125 {
      if let delegate = delegate as? ComposeTextViewDelegate {
        if delegate.textViewDidPressArrowDown(self, event: event) {
          return
        }
      }
    }

    // Handle arrow left key
    if event.keyCode == 123 {
      if let delegate = delegate as? ComposeTextViewDelegate {
        if delegate.textViewDidPressArrowLeft(self, event: event) {
          return
        }
      }
    }

    // Handle arrow right key
    if event.keyCode == 124 {
      if let delegate = delegate as? ComposeTextViewDelegate {
        if delegate.textViewDidPressArrowRight(self, event: event) {
          return
        }
      }
    }

    // Handle tab key
    if event.keyCode == 48 {
      if let delegate = delegate as? ComposeTextViewDelegate {
        if delegate.textViewDidPressTab(self) {
          return
        }
      }
    }

    // Handle escape key
    if event.keyCode == 53 {
      if let delegate = delegate as? ComposeTextViewDelegate {
        if delegate.textViewDidPressEscape(self) {
          return
        }
      }
    }

    isHandlingKeyDown = true
    defer { isHandlingKeyDown = false }
    super.keyDown(with: event)
  }

  /// Ctrl-N is forward and Ctrl-P is back, by character so other keyboard layouts match too.
  static func completionNavigationDirection(for event: NSEvent) -> Bool? {
    guard event.modifierFlags.intersection([.command, .control, .option, .shift]) == [.control] else { return nil }
    switch event.charactersIgnoringModifiers?.lowercased() {
      case "n": return true
      case "p": return false
      default: return nil
    }
  }

  private func handleReturnKey(_ event: NSEvent) -> Bool {
    guard let delegate = delegate as? ComposeTextViewDelegate else { return false }
    let actionModifiers = event.modifierFlags.intersection([.command, .control, .option, .shift])
    if actionModifiers == [.option] {
      return delegate.textViewDidPressOptionReturn(self)
    } else if event.modifierFlags.contains(.command) {
      return delegate.textViewDidPressCommandReturn(self)
    } else if !event.modifierFlags.contains(.shift), !event.modifierFlags.contains(.control),
              !event.modifierFlags.contains(.option)
    {
      return delegate.textViewDidPressReturn(self)
    }
    return false
  }

  override func doCommand(by selector: Selector) {
    // A Korean input method commits its syllable on Return and then passes the Return on as a
    // newline; give that its compose meaning (send). Japanese and Chinese ones consume it.
    if selector == #selector(insertNewline(_:)), let event = inputMethodKeyEvent, event.keyCode == 36,
       !hasMarkedText(), handleReturnKey(event)
    {
      return
    }
    super.doCommand(by: selector)
  }

  override func insertText(_ insertString: Any, replacementRange: NSRange) {
    guard isHandlingKeyDown,
          let text = insertString as? String,
          let replacement = ComposeAutoPairEditing.insertionReplacement(
            in: string,
            selectedRange: selectedRange(),
            replacementRange: replacementRange,
            insertedText: text
          )
    else {
      super.insertText(insertString, replacementRange: replacementRange)
      return
    }

    applyAutoPairReplacement(replacement)
  }

  override func deleteBackward(_ sender: Any?) {
    if revertSmartLinkAtCaret() {
      return
    }
    guard let replacement = ComposeAutoPairEditing.deletionReplacement(
      in: string,
      selectedRange: selectedRange()
    ) else {
      super.deleteBackward(sender)
      return
    }

    applyAutoPairReplacement(replacement)
  }

  private func applyAutoPairReplacement(_ replacement: ComposeAutoPairEditing.Replacement) {
    if replacement.text.isEmpty, replacement.range.length == 0 {
      setSelectedRange(replacement.selectedRange)
      return
    }

    updateTypingAttributesIfNeeded()

    guard shouldChangeText(in: replacement.range, replacementString: replacement.text) else { return }

    guard let textStorage else {
      super.insertText(replacement.text, replacementRange: replacement.range)
      setSelectedRange(replacement.selectedRange)
      return
    }

    let attributed = attributedString(for: replacement, in: textStorage)
    textStorage.replaceCharacters(in: replacement.range, with: attributed)
    setSelectedRange(replacement.selectedRange)
    didChangeText()
  }

  private func attributedString(
    for replacement: ComposeAutoPairEditing.Replacement,
    in textStorage: NSTextStorage
  ) -> NSAttributedString {
    let attributed = NSMutableAttributedString(string: replacement.text, attributes: typingAttributes)

    if let preservedTextRange = replacement.preservedTextRange,
       NSMaxRange(preservedTextRange) <= attributed.length,
       NSMaxRange(replacement.range) <= textStorage.length
    {
      let preserved = textStorage.attributedSubstring(from: replacement.range)
      attributed.replaceCharacters(in: preservedTextRange, with: preserved)
    }

    return attributed
  }

  override func didChangeText() {
    super.didChangeText()
    stripEmailLinkAttributes()
    pastedLinkSession.validate()
  }

  override func shouldChangeText(in affectedCharRange: NSRange, replacementString: String?) -> Bool {
    guard super.shouldChangeText(in: affectedCharRange, replacementString: replacementString) else {
      return false
    }

    pastedLinkSession.willChange(range: affectedCharRange, replacement: replacementString ?? "")
    return true
  }

  @discardableResult
  override func becomeFirstResponder() -> Bool {
    let result = super.becomeFirstResponder()
    if result {
      (delegate as? ComposeTextViewDelegate)?.textViewDidGainFocus(self)
    }
    return result
  }

  @discardableResult
  override func resignFirstResponder() -> Bool {
    let result = super.resignFirstResponder()
    if result {
      (delegate as? ComposeTextViewDelegate)?.textViewDidLoseFocus(self)
    }
    return result
  }

  public func handleAttachments(from pasteboard: NSPasteboard, includeText: Bool = true) -> Bool {
    let result = InlinePasteboard.findAttachmentsResult(from: pasteboard, includeText: includeText)
    let attachments = result.attachments

    if let failure = preferredFailure(from: result.failures) {
      (delegate as? ComposeTextViewDelegate)?.textView(self, didFailToPasteAttachment: failure)
    }

    for attachment in attachments {
      switch attachment {
        case let .image(image, url):
          notifyDelegateAboutImage(image, url)
        case let .animatedImage(url):
          notifyDelegateAboutAnimatedImage(url)
        case let .video(url, _):
          notifyDelegateAboutVideo(url)
        case let .file(url, _):
          notifyDelegateAboutFile(url)
        case let .text(text):
          insertPlainText(text)
      }
    }

    return !attachments.isEmpty
  }

  private func preferredFailure(from failures: [PasteboardAttachmentFailure]) -> PasteboardAttachmentFailure? {
    failures.first(where: { $0.isTelegramSource }) ?? failures.first
  }

  private func stripEmailLinkAttributes() {
    guard !isStrippingEmailLinks else { return }
    guard let textStorage else { return }

    isStrippingEmailLinks = true
    let fullRange = NSRange(location: 0, length: textStorage.length)
    textStorage.enumerateAttribute(.link, in: fullRange, options: []) { value, range, _ in
      let urlString: String? = {
        if let url = value as? URL { return url.absoluteString }
        if let string = value as? String { return string }
        return nil
      }()

      guard let urlString, let url = URL(string: urlString) else { return }
      if url.scheme?.lowercased() == "mailto" {
        textStorage.removeAttribute(.link, range: range)
      }
    }
    isStrippingEmailLinks = false
  }

  private func notifyDelegateAboutImage(_ image: NSImage, _ url: URL? = nil) {
    (delegate as? ComposeTextViewDelegate)?.textView(self, didReceiveImage: image, url: url)
  }

  private func notifyDelegateAboutFile(_ file: URL) {
    (delegate as? ComposeTextViewDelegate)?.textView(self, didReceiveFile: file)
  }

  private func notifyDelegateAboutVideo(_ url: URL) {
    (delegate as? ComposeTextViewDelegate)?.textView(self, didReceiveVideo: url)
  }

  private func notifyDelegateAboutAnimatedImage(_ url: URL) {
    (delegate as? ComposeTextViewDelegate)?.textView(self, didReceiveAnimatedImage: url)
  }

  private func notifyDelegateAboutFormattingChange() {
    (delegate as? ComposeTextViewDelegate)?.textViewDidChangeFormatting(self)
  }

  @objc func toggleBold(_ sender: Any?) {
    let range = selectedRange()
    guard range.location != NSNotFound else { return }

    if range.length == 0 {
      toggleTypingAttributesBold()
      return
    }

    toggleBold(in: range)
  }

  @objc func toggleItalic(_ sender: Any?) {
    toggleFontTrait(
      actionName: italicUndoActionName,
      attribute: .italic,
      contains: { NSFontManager.shared.traits(of: $0).contains(.italicFontMask) },
      convert: { font, enabled in
        enabled
          ? NSFontManager.shared.convert(font, toHaveTrait: .italicFontMask)
          : NSFontManager.shared.convert(font, toNotHaveTrait: .italicFontMask)
      }
    )
  }

  @objc func toggleUnderline(_ sender: Any?) { toggleStyle(.underline, actionName: "Underline") }
  @objc func toggleStrikethrough(_ sender: Any?) { toggleStyle(.strikethrough, actionName: "Strikethrough") }
  @objc func toggleHighlight(_ sender: Any?) { toggleStyle(.highlight, actionName: "Highlight") }

  private func toggleStyle(_ style: InlineTextStyle, actionName: String) {
    guard isEditable, selectedRange().location != NSNotFound else { return }
    let range = clampedRange(selectedRange())
    registerUndo(FormattingSnapshot(
      attributedString: NSAttributedString(attributedString: attributedString()),
      selectedRange: range, typingAttributes: typingAttributes, actionName: actionName
    ))
    if range.length == 0 {
      typingAttributes = style.settingEnabled(typingAttributes[style.marker] as? Bool != true, in: typingAttributes)
    } else if let textStorage {
      let enabled = !style.isEnabled(in: textStorage, range: range)
      textStorage.beginEditing()
      style.setEnabled(enabled, in: textStorage, range: range)
      textStorage.endEditing()
      setSelectedRange(range)
    }
    notifyDelegateAboutFormattingChange()
  }

  @objc func toggleInlineCode(_ sender: Any?) {
    let range = selectedRange()
    guard range.location != NSNotFound else { return }

    let snapshot = FormattingSnapshot(
      attributedString: NSAttributedString(attributedString: attributedString()),
      selectedRange: range,
      typingAttributes: typingAttributes,
      actionName: inlineCodeUndoActionName
    )
    registerUndo(snapshot)

    if range.length == 0 {
      let enabled = typingAttributes[.inlineCode] == nil
      var attributes = typingAttributes
      attributes[.inlineCode] = enabled ? true : nil
      attributes[.font] = enabled
        ? ComposeTextEditor.codeFont
        : ComposeTextEditor.font
      typingAttributes = attributes
    } else if let textStorage {
      let enabled = textStorage.attribute(.inlineCode, at: range.location, effectiveRange: nil) == nil
      textStorage.beginEditing()
      if enabled {
        textStorage.addAttribute(.inlineCode, value: true, range: range)
        textStorage.addAttribute(
          .font,
          value: ComposeTextEditor.codeFont,
          range: range
        )
      } else {
        textStorage.removeAttribute(.inlineCode, range: range)
        textStorage.addAttribute(.font, value: ComposeTextEditor.font, range: range)
      }
      textStorage.endEditing()
      setSelectedRange(range)
    }
    notifyDelegateAboutFormattingChange()
  }

  override func copy(_ sender: Any?) {
    if !copySemanticSelection() { super.copy(sender) }
  }

  override func cut(_ sender: Any?) {
    if copySemanticSelection() {
      delete(sender)
    } else {
      super.cut(sender)
    }
  }

  private func copySemanticSelection() -> Bool {
    guard selectedRanges.count == 1, let textStorage else { return false }
    return ComposeTextPasteboard.copy(textStorage, selection: selectedRange())
  }

  override func paste(_ sender: Any?) {
    // Intercept non-text content (files/images/videos) and route through our attachment pipeline.
    if handleAttachments(from: .general, includeText: false) {
      return
    }

    if let range = selectedLinkTextRange(), let urlString = Self.linkURLString(from: .general) {
      applyLink(urlString, to: range)
      return
    }

    if let reference = ThreadReferencePasteboard.reference() {
      var attributes = defaultTypingAttributes
      attributes[.foregroundColor] = ComposeTextEditor.linkColor
      attributes[.threadLink] = ThreadLinkTarget.chatId(reference.chatId)
      attributes[.cursor] = NSCursor.pointingHand
      let linkedText = NSAttributedString(string: reference.label, attributes: attributes)
      insertText(linkedText, replacementRange: selectedRange())
      resetTypingAttributesToDefault()
      return
    }

    // Text copied from messages pastes as its Markdown, keeping mentions and thread links live.
    if let text = MessageClipboard.composerText(configuration: .init(
      font: ComposeTextEditor.font,
      primaryColor: ComposeTextEditor.textColor,
      linkColor: ComposeTextEditor.linkColor,
      convertMentionsToLink: false
    )) {
      // No link-title replacement: it would rewrite the URL inside Markdown link syntax.
      insertText(text, replacementRange: selectedRange())
      resetTypingAttributesToDefault()
      return
    }

    if let text = ComposeTextPasteboard.attributedText(configuration: .init(
      font: ComposeTextEditor.font,
      primaryColor: ComposeTextEditor.textColor,
      linkColor: ComposeTextEditor.linkColor,
      convertMentionsToLink: false
    )) {
      insertText(text, replacementRange: selectedRange())
      resetTypingAttributesToDefault()
      return
    }

    // Keep formatting editable as Markdown source in compose. AppKit still
    // handles insertion and undo, with only our own typing attributes applied.
    let beforeRange = clampedRange(selectedRange())
    let beforeLength = (string as NSString).length

    resetTypingAttributesToDefault()
    if let markdown = MessageTextPasteboard.markdown() {
      let text = NSAttributedString(string: markdown, attributes: defaultTypingAttributes)
      insertText(text, replacementRange: beforeRange)
    } else {
      super.pasteAsPlainText(sender)
    }
    resetTypingAttributesToDefault()
    finishPastedText(replacedRange: beforeRange, previousLength: beforeLength)
    DispatchQueue.main.async { [weak self] in
      self?.resetTypingAttributesToDefault()
    }
  }

  private func finishPastedText(replacedRange: NSRange, previousLength: Int) {
    guard let textStorage else { return }
    let insertedLength = textStorage.length - (previousLength - replacedRange.length)
    guard insertedLength > 0 else { return }
    let range = NSRange(location: replacedRange.location, length: insertedLength)
    let links = ComposeLinkPaste.links(in: textStorage, range: range)
    for link in links {
      textStorage.addAttributes(linkAttributes(urlString: link.url.absoluteString), range: link.range)
    }
    resetTypingAttributesToDefault()
    if !links.isEmpty { didChangeText() }
    guard INUserSettings.current.compose.replacePastedLinksWithTitles else { return }
    let peer = smartLinkPeer
    pastedLinkSession.pasted(links: links) { url in
      try await ExternalResourceSearchClient.resolveLinkLabel(peer: peer, url: url)
    }
  }

  private func replacePastedLink(
    range: NSRange,
    replacement: NSAttributedString,
    selection: NSRange,
    action: String
  ) -> Bool {
    guard !hasMarkedText(), let textStorage else { return false }
    breakUndoCoalescing()
    guard shouldChangeText(in: range, replacementString: replacement.string) else { return false }
    textStorage.replaceCharacters(in: range, with: replacement)
    setSelectedRange(selection)
    resetTypingAttributesToDefault()
    didChangeText()
    undoManager?.setActionName(action)
    breakUndoCoalescing()
    return true
  }

  func resetPastedLinks() { pastedLinkSession.reset() }

  @discardableResult
  func revertLatestSmartLink() -> Bool { pastedLinkSession.revertLatest() }

  private func revertSmartLinkAtCaret() -> Bool { pastedLinkSession.revertAtCaret() }

  override func menu(for event: NSEvent) -> NSMenu? {
    let menu = (super.menu(for: event)?.copy() as? NSMenu) ?? NSMenu()
    guard selectedLinkTextRange() != nil else { return menu }

    menu.addItem(.separator())

    let item = NSMenuItem(title: String(localized: "Make Link..."), action: #selector(makeLink(_:)), keyEquivalent: "")
    item.target = self
    item.image = NSImage(systemSymbolName: "link", accessibilityDescription: nil)
    menu.addItem(item)

    return menu
  }

  @objc func makeLink(_ sender: Any?) {
    guard let range = selectedLinkTextRange() else { return }

    let prefill = existingLinkURLString(in: range) ?? Self.linkURLString(from: .general) ?? ""
    guard let urlString = promptForLinkURL(prefill: prefill) else { return }

    applyLink(urlString, to: range)
  }

  override func validateUserInterfaceItem(_ item: any NSValidatedUserInterfaceItem) -> Bool {
    switch item.action {
    case #selector(makeLink(_:)):
      selectedLinkTextRange() != nil
    case #selector(toggleBold(_:)), #selector(toggleItalic(_:)), #selector(toggleInlineCode(_:)),
         #selector(toggleUnderline(_:)), #selector(toggleStrikethrough(_:)), #selector(toggleHighlight(_:)):
      isEditable
    default:
      super.validateUserInterfaceItem(item)
    }
  }

  private func promptForLinkURL(prefill: String) -> String? {
    let input = NSTextField(string: prefill)
    input.placeholderString = "https://example.com"
    input.frame = NSRect(x: 0, y: 0, width: 320, height: 24)

    let alert = NSAlert()
    alert.messageText = String(localized: "Make Link")
    alert.informativeText = String(localized: "Enter a URL for the selected text.")
    alert.addButton(withTitle: String(localized: "Add Link"))
    alert.addButton(withTitle: String(localized: "Cancel"))
    alert.accessoryView = input
    alert.window.initialFirstResponder = input

    guard alert.runModal() == .alertFirstButtonReturn else { return nil }
    guard let urlString = ComposeLinkPaste.normalizedURLString(from: input.stringValue) else {
      NSSound.beep()
      return nil
    }

    return urlString
  }

  private func selectedLinkTextRange() -> NSRange? {
    let range = selectedRange()
    guard range.location != NSNotFound else { return nil }

    let safeRange = clampedRange(range)
    guard safeRange.length > 0 else { return nil }

    let selectedText = (string as NSString).substring(with: safeRange)
    guard !selectedText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return nil }

    return safeRange
  }

  private func applyLink(_ urlString: String, to range: NSRange) {
    guard let textStorage else { return }

    let safeRange = clampedRange(range)
    guard safeRange.length > 0 else { return }
    pastedLinkSession.willChange(range: safeRange, replacement: (string as NSString).substring(with: safeRange))

    let snapshot = FormattingSnapshot(
      attributedString: NSAttributedString(attributedString: attributedString()),
      selectedRange: selectedRange(),
      typingAttributes: typingAttributes,
      actionName: linkUndoActionName
    )
    registerUndo(snapshot)

    textStorage.beginEditing()
    textStorage.removeAttribute(.emailAddress, range: safeRange)
    textStorage.removeAttribute(.phoneNumber, range: safeRange)
    textStorage.addAttributes(linkAttributes(urlString: urlString), range: safeRange)
    InlineTextStyle.reapply(to: textStorage)
    textStorage.endEditing()

    setSelectedRange(ComposeLinkPaste.selectionAfterApplyingLink(to: safeRange))
    resetTypingAttributesToDefault()
    notifyDelegateAboutFormattingChange()
  }

  private func existingLinkURLString(in range: NSRange) -> String? {
    guard let textStorage, range.location < textStorage.length else { return nil }

    let value = textStorage.attribute(.link, at: range.location, effectiveRange: nil)
    if let url = value as? URL {
      return ComposeLinkPaste.normalizedURLString(from: url)
    }

    if let string = value as? String {
      return ComposeLinkPaste.normalizedURLString(from: string)
    }

    return nil
  }

  private func linkAttributes(urlString: String) -> [NSAttributedString.Key: Any] {
    [
      .foregroundColor: ComposeTextEditor.linkColor,
      .link: urlString,
      .underlineStyle: 0,
      .cursor: NSCursor.pointingHand,
    ]
  }

  private func clampedRange(_ range: NSRange) -> NSRange {
    let length = (string as NSString).length
    let location = min(max(0, range.location), length)
    let safeLength = min(max(0, range.length), length - location)
    return NSRange(location: location, length: safeLength)
  }

  private static func linkURLString(from pasteboard: NSPasteboard) -> String? {
    if let string = pasteboard.string(forType: .string) {
      return ComposeLinkPaste.normalizedURLString(from: string)
    }

    let options: [NSPasteboard.ReadingOptionKey: Any] = [
      .urlReadingFileURLsOnly: false,
    ]
    let objects = pasteboard.readObjects(forClasses: [NSURL.self], options: options) ?? []
    for object in objects {
      if let url = object as? URL, let urlString = ComposeLinkPaste.normalizedURLString(from: url) {
        return urlString
      }

      if let url = object as? NSURL, let urlString = ComposeLinkPaste.normalizedURLString(from: url as URL) {
        return urlString
      }
    }

    return nil
  }

  private func insertPlainText(_ inputText: String, replacementRange: NSRange? = nil) {
    // Ignore whitespace-only pastes, but preserve spaces/newlines when content exists.
    guard inputText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false else { return }
    let text = inputText.trimmingCharacters(in: .newlines)

    // Ensure we don't leak mention/code styles into the inserted text.
    updateTypingAttributesIfNeeded()

    let currentLength = (string as NSString).length
    var range = replacementRange ?? selectedRange()
    if range.location == NSNotFound {
      range = NSRange(location: currentLength, length: 0)
    } else {
      range.location = min(range.location, currentLength)
      range.length = min(range.length, currentLength - range.location)
    }

    insertText(text, replacementRange: range)
  }

  // MARK: - Drag & Drop Handling

  override func registerForDraggedTypes(_ newTypes: [NSPasteboard.PasteboardType]) {
    var types = newTypes
    types.append(contentsOf: InlinePasteboard.draggedTypes)

    super.registerForDraggedTypes(types)
  }

  override func draggingEntered(_ sender: NSDraggingInfo) -> NSDragOperation {
    if LocalDragSurfaceGuard.isDragFromSameSurface(source: sender.draggingSource, destinationView: self) {
      return []
    }

    let pasteboard = sender.draggingPasteboard
    return canHandlePasteboard(pasteboard) ? .copy : super.draggingEntered(sender)
  }

  private func canHandlePasteboard(_ pasteboard: NSPasteboard) -> Bool {
    InlinePasteboard.canImportAttachments(
      from: pasteboard,
      includeText: false
    )
  }

  override func performDragOperation(_ sender: NSDraggingInfo) -> Bool {
    if LocalDragSurfaceGuard.isDragFromSameSurface(source: sender.draggingSource, destinationView: self) {
      return false
    }

    // Prefer routing non-text content through our attachment pipeline.
    if handleAttachments(from: sender.draggingPasteboard, includeText: false) {
      return true
    }

    return super.performDragOperation(sender)
  }

  private func toggleTypingAttributesBold() {
    updateTypingAttributesIfNeeded()

    let snapshot = FormattingSnapshot(
      attributedString: NSAttributedString(attributedString: attributedString()),
      selectedRange: selectedRange(),
      typingAttributes: typingAttributes,
      actionName: boldUndoActionName
    )
    registerUndo(snapshot)

    let currentFont = (typingAttributes[.font] as? NSFont) ?? ComposeTextEditor.font
    let wantsBold = !PlatformFontTraits.isBold(currentFont)

    setTypingAttributesBold(wantsBold)
    notifyDelegateAboutFormattingChange()
  }

  private func toggleFontTrait(
    actionName: String,
    attribute: NSAttributedString.Key,
    contains: (NSFont) -> Bool,
    convert: (NSFont, Bool) -> NSFont
  ) {
    let range = selectedRange()
    guard range.location != NSNotFound else { return }

    let snapshot = FormattingSnapshot(
      attributedString: NSAttributedString(attributedString: attributedString()),
      selectedRange: range,
      typingAttributes: typingAttributes,
      actionName: actionName
    )
    registerUndo(snapshot)

    if range.length == 0 {
      var attributes = typingAttributes
      let font = (attributes[.font] as? NSFont) ?? ComposeTextEditor.font
      let enabled = !contains(font)
      attributes[.font] = convert(font, enabled)
      attributes[attribute] = enabled ? true : nil
      typingAttributes = attributes
    } else if let textStorage {
      let font = (textStorage.attribute(.font, at: range.location, effectiveRange: nil) as? NSFont)
        ?? ComposeTextEditor.font
      let enabled = !contains(font)
      var runs: [(NSRange, NSFont)] = []
      textStorage.enumerateAttribute(.font, in: range) { value, subrange, _ in
        runs.append((subrange, (value as? NSFont) ?? ComposeTextEditor.font))
      }
      textStorage.beginEditing()
      for (subrange, runFont) in runs {
        textStorage.addAttribute(.font, value: convert(runFont, enabled), range: subrange)
        if enabled {
          textStorage.addAttribute(attribute, value: true, range: subrange)
        } else {
          textStorage.removeAttribute(attribute, range: subrange)
        }
      }
      textStorage.endEditing()
      setSelectedRange(range)
    }
    notifyDelegateAboutFormattingChange()
  }

  private func toggleBold(in range: NSRange) {
    guard let textStorage else { return }

    let fullRange = NSRange(location: 0, length: textStorage.length)
    let safeRange = NSIntersectionRange(range, fullRange)
    guard safeRange.length > 0 else { return }

    let snapshot = FormattingSnapshot(
      attributedString: NSAttributedString(attributedString: attributedString()),
      selectedRange: selectedRange(),
      typingAttributes: typingAttributes,
      actionName: boldUndoActionName
    )
    registerUndo(snapshot)

    let wantsBold = !isRangeFullyBold(safeRange)
    var fontRuns: [(range: NSRange, font: NSFont)] = []

    textStorage.enumerateAttribute(.font, in: safeRange, options: []) { value, subrange, _ in
      fontRuns.append((subrange, (value as? NSFont) ?? ComposeTextEditor.font))
    }

    textStorage.beginEditing()
    for fontRun in fontRuns {
      textStorage.addAttribute(
        .font,
        value: PlatformFontTraits.settingBold(wantsBold, on: fontRun.font),
        range: fontRun.range
      )
    }
    textStorage.endEditing()

    setTypingAttributesBold(wantsBold)
    setSelectedRange(safeRange)
    notifyDelegateAboutFormattingChange()
  }

  private func isRangeFullyBold(_ range: NSRange) -> Bool {
    guard range.length > 0 else { return false }

    var sawCharacters = false
    var allBold = true
    attributedString().enumerateAttribute(.font, in: range, options: []) { value, _, stop in
      sawCharacters = true
      let font = (value as? NSFont) ?? ComposeTextEditor.font
      if !PlatformFontTraits.isBold(font) {
        allBold = false
        stop.pointee = true
      }
    }

    return sawCharacters && allBold
  }

  private func registerUndo(_ snapshot: FormattingSnapshot) {
    undoManager?.registerUndo(withTarget: self) { target in
      target.restoreFormattingSnapshot(snapshot)
    }
    undoManager?.setActionName(snapshot.actionName)
  }

  private func restoreFormattingSnapshot(_ snapshot: FormattingSnapshot) {
    registerUndo(
      FormattingSnapshot(
        attributedString: NSAttributedString(attributedString: attributedString()),
        selectedRange: selectedRange(),
        typingAttributes: typingAttributes,
        actionName: snapshot.actionName
      )
    )

    textStorage?.setAttributedString(snapshot.attributedString)
    setSelectedRange(snapshot.selectedRange)
    typingAttributes = snapshot.typingAttributes
    notifyDelegateAboutFormattingChange()
  }

  private func setTypingAttributesBold(_ wantsBold: Bool) {
    var newTypingAttributes = typingAttributes
    let currentFont = (newTypingAttributes[.font] as? NSFont) ?? ComposeTextEditor.font
    newTypingAttributes[.font] = PlatformFontTraits.settingBold(wantsBold, on: currentFont)
    newTypingAttributes[.underlineStyle] = newTypingAttributes[.richTextUnderline] as? Bool == true
      ? NSUnderlineStyle.single.rawValue : 0
    typingAttributes = newTypingAttributes
  }
}

private struct FormattingSnapshot {
  let attributedString: NSAttributedString
  let selectedRange: NSRange
  let typingAttributes: [NSAttributedString.Key: Any]
  let actionName: String
}
