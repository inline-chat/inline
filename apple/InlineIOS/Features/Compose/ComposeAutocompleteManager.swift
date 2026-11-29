import Combine
import InlineKit
import TextProcessing
import UIKit

@MainActor
protocol ComposeAutocompleteManagerDelegate: AnyObject {
  func composeAutocompleteManager(
    _ manager: ComposeAutocompleteManager,
    didInsert item: ComposeAutocompleteItem,
    for range: NSRange,
    activation: ComposeAutocompleteSelectionActivation
  )
}

@MainActor
final class ComposeAutocompleteManager: NSObject {
  private struct PresentationSession: Equatable {
    let kind: ComposeAutocompleteKind
    let triggerLocation: Int

    init(match: ComposeAutocompleteMatch) {
      kind = match.kind
      triggerLocation = match.range.location
    }
  }

  private static let autoPickExactMentionEnabled = true
  private static let removeMentionOnEditEnabled = true

  weak var delegate: ComposeAutocompleteManagerDelegate?

  private let mentionDetector = MentionDetector()
  private let slashCommandDetector = SlashCommandDetector()
  private let threadLinkDetector = ThreadLinkDetector()
  private let emojiDetector = EmojiAutocompleteDetector()
  private let mentionViewModel: MentionCompletionViewModel
  private let commandViewModel: PeerBotCommandsViewModel
  /// Observed only while a mention match is open.
  private let mentionSource: MentionCandidatesSource
  private let peerId: InlineKit.Peer
  private let viewModel: ComposeAutocompleteViewModel
  private var completionConstraints: [NSLayoutConstraint] = []
  private var cancellables = Set<AnyCancellable>()
  private var commandLoadTask: Task<Void, Never>?
  private var loadingPresentationTask: Task<Void, Never>?
  private var commandLoadStateOverride: ComposeAutocompleteLoadState?
  private var suppressMentionDetection = false
  private var presentationSession: PresentationSession?

  private var completionView: ComposeAutocompleteCompletionView?
  private let commandArgsHintView = ComposeCommandArgsHintView()
  private var commandHintLoadTask: Task<Void, Never>?
  private weak var textView: UITextView?
  private weak var parentView: UIView?
  private weak var anchorView: UIView?

  init(database: AppDatabase, chatId: Int64, peerId: InlineKit.Peer, spaceId: Int64?) {
    let mentionViewModel = MentionCompletionViewModel()
    let commandViewModel = PeerBotCommandsViewModel(peer: peerId)
    self.mentionViewModel = mentionViewModel
    self.commandViewModel = commandViewModel
    self.peerId = peerId
    mentionSource = MentionCandidatesSource(db: database, scope: .chat(chatId: chatId, peer: peerId))
    viewModel = ComposeAutocompleteViewModel(
      db: database,
      peer: peerId,
      spaceId: spaceId,
      recentThreadChatIds: { limit in
        Self.recentThreadChatIds(limit: limit)
      },
      mentionItems: { query, limit in
        mentionViewModel.filter(with: query)
        return mentionViewModel.items.prefix(limit).map(Self.autocompleteItem(for:))
      },
      commandItems: { query, limit in
        // The menu scrolls; the shared mention/thread limit would hide app commands behind bot ones.
        commandViewModel.commandSuggestions(matching: query)
          .prefix(max(limit, Self.commandLimit))
          .map(Self.autocompleteItem(for:))
      },
      emojiItems: { query, limit in
        ComposeEmojiAutocompleteProvider.items(matching: query, limit: limit)
      },
      externalResourceItems: { query, limit in
        try await ExternalResourceSearchClient.search(
          peer: peerId,
          query: query,
          limit: limit
        )
      }
    )
    super.init()
    bindViewModel()
    bindMentionCandidates()
  }

  func configure(spaceId: Int64?) {
    viewModel.configure(spaceId: spaceId)
  }

  func attachTo(textView: UITextView, anchorView: UIView, parentView: UIView) {
    self.textView = textView
    self.anchorView = anchorView
    self.parentView = parentView
    setupCompletionView()
    installCompletionViewIfNeeded()
  }

  func handleTextChange(in textView: UITextView) -> Bool {
    completionView?.setKeyboardSelectionVisible(false)
    refreshCommandArgsHint(in: textView)
    guard textView.isFirstResponder,
          let match = detectMatchAtCursor(in: textView)
    else {
      dismissCompletion()
      return false
    }

    if match.kind == .mention {
      // Before `update`, so the first session's synchronous read fills its first frame.
      if viewModel.match?.kind != .mention {
        mentionSource.beginSession()
      }
    } else {
      mentionSource.endSession()
    }
    viewModel.update(match: match)
    loadCommandsIfNeeded(for: match)
    return true
  }

  /// The required argument `text` is missing (`/queue` alone). Compose keeps the text instead of
  /// sending it, since the bot could only answer with its usage.
  func missingRequiredCommandArgsHint(in text: String) -> ComposeCommandArgsHint? {
    commandViewModel.missingRequiredArgsHint(in: text)
  }

  func flagMissingCommandArgs(_ hint: ComposeCommandArgsHint) {
    guard let textView else { return }
    dismissCompletion()
    commandArgsHintView.flagMissing(hint, in: textView)
  }

  /// Draws the argument placeholder after a command that takes one (`/queue ▏instruction`).
  func refreshCommandArgsHint(in textView: UITextView) {
    let text = textView.text ?? ""
    commandArgsHintView.update(hint: commandViewModel.pendingArgsHint(in: text), in: textView)
    // A restored draft or a typed `/queue ` may come before the picker ever loaded the catalog.
    guard text.first == "/", commandViewModel.loadState == .idle, commandHintLoadTask == nil else { return }
    let commandViewModel = commandViewModel
    commandHintLoadTask = Task { @MainActor [weak self, weak textView] in
      await commandViewModel.ensureLoaded()
      guard let self else { return }
      commandHintLoadTask = nil
      guard let textView else { return }
      commandArgsHintView.update(hint: commandViewModel.pendingArgsHint(in: textView.text ?? ""), in: textView)
    }
  }

  func handleIncomingText(_ text: String) {
    guard suppressMentionDetection, !text.isEmpty else { return }
    let delimiters = CharacterSet.whitespacesAndNewlines
      .union(CharacterSet(charactersIn: ".,!?;:"))
    if text.unicodeScalars.contains(where: { !delimiters.contains($0) }) {
      suppressMentionDetection = false
    }
  }

  func handleKeyPress(_ key: String) -> Bool {
    guard let completionView, completionView.isVisible else { return false }

    if key == "Escape" {
      dismissCompletion(suppressCurrentMatch: true)
      return true
    }

    guard completionView.canSelectItems else { return false }

    switch key {
    case "ArrowUp":
      completionView.setKeyboardSelectionVisible(true)
      viewModel.selectPrevious()
      return true
    case "ArrowDown":
      completionView.setKeyboardSelectionVisible(true)
      viewModel.selectNext()
      return true
    case "Enter":
      return completionView.selectCurrentItem(activation: .primary)
    case "Tab":
      return completionView.selectCurrentItem(activation: .completionOnly)
    default:
      return false
    }
  }

  func dismissCompletion(suppressCurrentMatch: Bool = false) {
    cancelLoadingPresentation()
    presentationSession = nil
    viewModel.hide(suppressCurrentMatch: suppressCurrentMatch)
    completionView?.hide()
    mentionSource.endSession()
  }

  func cleanup() {
    dismissCompletion()
    NSLayoutConstraint.deactivate(completionConstraints)
    completionConstraints.removeAll()
    completionView?.removeFromSuperview()
    completionView = nil
    commandLoadTask?.cancel()
    commandLoadTask = nil
    cancellables.removeAll()
  }

  private func bindViewModel() {
    Publishers.CombineLatest4(
      viewModel.$items,
      viewModel.$selectedIndex,
      viewModel.$match,
      viewModel.$loadState
    )
    .sink { [weak self] items, selectedIndex, match, loadState in
      guard let self else { return }
      Task { @MainActor [weak self] in
        self?.renderCompletion(
          items: items,
          selectedIndex: selectedIndex,
          match: match,
          loadState: loadState
        )
      }
    }
    .store(in: &cancellables)
  }

  private func bindMentionCandidates() {
    mentionSource.updates
      .sink { [weak self] candidates in
        // Sent on the main actor, synchronously for the first session's read.
        MainActor.assumeIsolated {
          self?.applyMentionCandidates(candidates)
        }
      }
      .store(in: &cancellables)
  }

  private func applyMentionCandidates(_ candidates: MentionCompletionCandidates) {
    mentionViewModel.updateCandidates(candidates)
    if viewModel.match?.kind == .mention {
      viewModel.reloadCurrentMatch()
    }
  }

  private func setupCompletionView() {
    guard completionView == nil else { return }
    let view = ComposeAutocompleteCompletionView()
    view.delegate = self
    completionView = view
  }

  private func installCompletionViewIfNeeded() {
    guard let completionView, let parentView, let anchorView else { return }
    guard completionView.superview == nil else {
      parentView.bringSubviewToFront(completionView)
      return
    }

    parentView.addSubview(completionView)
    let topLimit = completionView.topAnchor.constraint(
      greaterThanOrEqualTo: parentView.safeAreaLayoutGuide.topAnchor,
      constant: 8
    )
    completionConstraints = [
      completionView.leadingAnchor.constraint(equalTo: anchorView.leadingAnchor),
      completionView.trailingAnchor.constraint(equalTo: anchorView.trailingAnchor),
      completionView.bottomAnchor.constraint(equalTo: anchorView.topAnchor, constant: -8),
      topLimit,
    ]
    NSLayoutConstraint.activate(completionConstraints)
  }

  private static let commandLimit = 40

  private static func recentThreadChatIds(limit: Int) -> [Int64] {
    var ids: [Int64] = []
    var seen = Set<Int64>()

    func append(_ destination: Navigation.Destination?) {
      guard let destination,
            ids.count < limit,
            case let .chat(peer) = destination,
            let chatId = peer.asThreadId(),
            seen.insert(chatId).inserted
      else {
        return
      }
      ids.append(chatId)
    }

    append(Navigation.shared.activeDestination)
    for destination in Navigation.shared.pathComponents.reversed() {
      append(destination)
    }

    return ids
  }

  private func detectMatchAtCursor(in textView: UITextView) -> ComposeAutocompleteMatch? {
    guard textView.markedTextRange == nil,
          textView.selectedRange.length == 0,
          (textView as? ComposeTextView)?.isCursorInCodeBlock != true
    else {
      return nil
    }

    let cursorPosition = textView.selectedRange.location
    let attributedText = textView.attributedText ?? NSAttributedString()

    if let range = slashCommandDetector.detectSlashCommandAt(
      cursorPosition: cursorPosition,
      in: attributedText
    ), NSMaxRange(range.range) == cursorPosition,
       !hasEntityAttribute(in: range.range, attributedText: attributedText) {
      return ComposeAutocompleteMatch(kind: .command, range: range.range, query: range.query)
    }

    if let threadRange = threadLinkDetector.detectThreadLinkAt(cursorPosition: cursorPosition, in: attributedText),
       isThreadCursorAtTokenEnd(cursorPosition, in: attributedText.string),
       !hasEntityAttribute(in: threadRange.range, attributedText: attributedText) {
      return ComposeAutocompleteMatch(kind: .thread, range: threadRange.range, query: threadRange.query)
    }

    if let referenceRange = threadLinkDetector.detectThreadNumberReferenceAt(
      cursorPosition: cursorPosition,
      in: attributedText
    ), !hasEntityAttribute(in: referenceRange.range, attributedText: attributedText) {
      return ComposeAutocompleteMatch(
        kind: .threadNumber,
        range: referenceRange.range,
        query: referenceRange.query
      )
    }

    if !suppressMentionDetection,
       let range = mentionDetector.detectMentionAt(cursorPosition: cursorPosition, in: attributedText),
       NSMaxRange(range.range) == cursorPosition,
       !hasEntityAttribute(in: range.range, attributedText: attributedText) {
      return ComposeAutocompleteMatch(kind: .mention, range: range.range, query: range.query)
    }

    if let range = emojiDetector.detectEmojiAutocompleteAt(
      cursorPosition: cursorPosition,
      in: attributedText
    ), NSMaxRange(range.range) == cursorPosition,
       !hasEntityAttribute(in: range.range, attributedText: attributedText) {
      return ComposeAutocompleteMatch(kind: .emoji, range: range.range, query: range.query)
    }

    return nil
  }

  private func isThreadCursorAtTokenEnd(_ cursorPosition: Int, in text: String) -> Bool {
    let text = text as NSString
    guard cursorPosition < text.length else { return true }
    let nextCharacter = text.character(at: cursorPosition)
    if nextCharacter == 10 || nextCharacter == 13 {
      return true
    }
    return nextCharacter == 93 &&
      cursorPosition + 1 < text.length &&
      text.character(at: cursorPosition + 1) == 93
  }

  private func hasEntityAttribute(in range: NSRange, attributedText: NSAttributedString) -> Bool {
    guard range.location != NSNotFound,
          range.length > 0,
          NSMaxRange(range) <= attributedText.length
    else {
      return false
    }

    var found = false
    attributedText.enumerateAttributes(in: range) { attributes, _, stop in
      found = attributes[.mentionUserId] != nil ||
        attributes[.mentionGroupId] != nil ||
        attributes[.botCommand] != nil ||
        attributes[.threadLink] != nil ||
        attributes[.link] != nil
      stop.pointee = ObjCBool(found)
    }
    return found
  }

  private func loadCommandsIfNeeded(for match: ComposeAutocompleteMatch) {
    guard match.kind == .command,
          commandViewModel.shouldAttemptLoad,
          commandLoadTask == nil
    else {
      return
    }

    // Cached commands stay visible while they revalidate.
    if commandViewModel.loadState != .loaded {
      commandLoadStateOverride = .loading
      renderCurrentState()
    }
    let commandViewModel = commandViewModel
    commandLoadTask = Task { @MainActor [weak self] in
      await commandViewModel.ensureLoaded()
      guard let self else { return }
      commandLoadTask = nil
      commandLoadStateOverride = nil
      guard !Task.isCancelled, viewModel.match?.kind == .command else { return }
      viewModel.reloadCurrentMatch()
    }
  }

  private func renderCurrentState() {
    renderCompletion(
      items: viewModel.items,
      selectedIndex: viewModel.selectedIndex,
      match: viewModel.match,
      loadState: viewModel.loadState
    )
  }

  private func renderCompletion(
    items: [ComposeAutocompleteItem],
    selectedIndex: Int,
    match: ComposeAutocompleteMatch?,
    loadState: ComposeAutocompleteLoadState
  ) {
    guard let completionView else { return }
    guard match == viewModel.match,
          items == viewModel.items,
          selectedIndex == viewModel.selectedIndex,
          loadState == viewModel.loadState
    else {
      return
    }
    guard let match else {
      cancelLoadingPresentation()
      presentationSession = nil
      completionView.hide()
      return
    }
    let effectiveLoadState = effectiveLoadState(for: match, fallback: loadState)
    if items.isEmpty, effectiveLoadState == .loading {
      handleLoadingPresentation(for: match, in: completionView)
      return
    }

    cancelLoadingPresentation()
    if items.isEmpty, effectiveLoadState == .failed {
      let session = PresentationSession(match: match)
      let shouldAnimatePresentation = session != presentationSession
      presentationSession = session
      completionView.update(
        items: [],
        selectedIndex: 0,
        placeholder: .failed
      )
      installCompletionViewIfNeeded()
      parentView?.bringSubviewToFront(completionView)
      completionView.show(animated: shouldAnimatePresentation)
      return
    }

    guard !items.isEmpty, items.allSatisfy({ $0.kind == match.kind }) else {
      completionView.hide()
      return
    }

    let session = PresentationSession(match: match)
    let shouldAnimatePresentation = session != presentationSession
    presentationSession = session
    completionView.update(items: items, selectedIndex: selectedIndex, placeholder: nil)
    installCompletionViewIfNeeded()
    if let parentView {
      parentView.bringSubviewToFront(completionView)
    }
    completionView.show(animated: shouldAnimatePresentation)
  }

  private func handleLoadingPresentation(
    for match: ComposeAutocompleteMatch,
    in completionView: ComposeAutocompleteCompletionView
  ) {
    let session = PresentationSession(match: match)
    if completionView.isVisible, session == presentationSession {
      cancelLoadingPresentation()
      completionView.setContentInteractionEnabled(false)
      return
    }

    completionView.hide()
    scheduleLoadingPresentation(for: match, session: session)
  }

  private func scheduleLoadingPresentation(
    for match: ComposeAutocompleteMatch,
    session: PresentationSession
  ) {
    cancelLoadingPresentation()
    loadingPresentationTask = Task { @MainActor [weak self] in
      do {
        try await Task.sleep(for: .milliseconds(180))
      } catch {
        return
      }

      guard let self,
            !Task.isCancelled,
            viewModel.match == match,
            viewModel.items.isEmpty,
            effectiveLoadState(for: match, fallback: viewModel.loadState) == .loading,
            let completionView
      else {
        return
      }

      loadingPresentationTask = nil
      let shouldAnimatePresentation = session != presentationSession
      presentationSession = session
      completionView.update(items: [], selectedIndex: 0, placeholder: .loading)
      installCompletionViewIfNeeded()
      parentView?.bringSubviewToFront(completionView)
      completionView.show(animated: shouldAnimatePresentation)
    }
  }

  private func cancelLoadingPresentation() {
    loadingPresentationTask?.cancel()
    loadingPresentationTask = nil
  }

  private func effectiveLoadState(
    for match: ComposeAutocompleteMatch,
    fallback: ComposeAutocompleteLoadState
  ) -> ComposeAutocompleteLoadState {
    guard match.kind == .command else { return fallback }
    if let commandLoadStateOverride {
      return commandLoadStateOverride
    }
    switch commandViewModel.loadState {
    case .loading:
      return .loading
    case .failed:
      return .failed
    case .idle, .loaded:
      return .idle
    }
  }

  private func replaceAutocomplete(
    in textView: UITextView,
    with item: ComposeAutocompleteItem,
    activation: ComposeAutocompleteSelectionActivation
  ) {
    guard textView.isFirstResponder,
          let match = viewModel.match,
          match.kind == item.kind,
          detectMatchAtCursor(in: textView) == match
    else {
      _ = handleTextChange(in: textView)
      return
    }
    let replacedRange = match.range
    let currentAttributedText = textView.attributedText ?? NSAttributedString()

    if case let .inlineCommand(command) = item.payload, command.argsHint == nil, activation == .completionOnly {
      // App-owned commands without arguments are never materialized as compose text on Tab: a
      // later Send could misroute that text to a bot or the chat instead of running the action.
      dismissCompletion()
      return
    }

    switch item.payload {
    case let .mention(mention):
      let mentionText = mentionViewModel.mentionText(for: mention)
      let result = replaceMentionResult(
        mention,
        in: currentAttributedText,
        range: match.range,
        mentionText: mentionText
      )
      apply(result.newAttributedText, cursorPosition: result.newCursorPosition, to: textView)

    case let .command(suggestion):
      let commandText = suggestion.insertionText.trimmingCharacters(in: .whitespacesAndNewlines)
      let result = slashCommandDetector.replaceSlashCommand(
        in: currentAttributedText,
        range: match.range,
        with: commandText,
        targetBotUserId: suggestion.botId
      )
      apply(result.newAttributedText, cursorPosition: result.newCursorPosition, to: textView)

    case let .inlineCommand(command):
      // `/rename` takes a title, so it goes into compose as plain text with its hint after it.
      if command.argsHint != nil {
        let result = slashCommandDetector.replaceSlashCommand(
          in: currentAttributedText,
          range: match.range,
          with: "/\(command.command)",
          marksBotCommand: false
        )
        apply(result.newAttributedText, cursorPosition: result.newCursorPosition, to: textView)
      }

    case let .thread(chatId, _, title):
      let result = if match.kind == .threadNumber,
                      let reference = item.threadReference {
        threadLinkDetector.replaceThreadNumberReference(
          in: currentAttributedText,
          range: match.range,
          with: reference,
          linkAttributes: threadLinkAttributes(for: textView),
          trailingAttributes: baseTextAttributes(for: textView)
        )
      } else {
        threadLinkDetector.replaceThreadLink(
          in: currentAttributedText,
          range: match.range,
          with: title,
          chatId: chatId,
          linkAttributes: threadLinkAttributes(for: textView),
          trailingAttributes: baseTextAttributes(for: textView)
        )
      }

      apply(result.newAttributedText, cursorPosition: result.newCursorPosition, to: textView)

    case let .externalResource(resource):
      let result = ExternalResourceLinkEditing.replaceReference(
        in: currentAttributedText,
        range: match.range,
        with: resource,
        linkAttributes: threadLinkAttributes(for: textView),
        trailingAttributes: baseTextAttributes(for: textView)
      )
      apply(result.newAttributedText, cursorPosition: result.newCursorPosition, to: textView)

    case let .emoji(value, _):
      let preferredValue = EmojiSkinTonePreferenceStore.current().applying(to: value)
      ComposeEmojiAutocompleteProvider.recordSelection(preferredValue)
      let result = emojiDetector.replaceEmojiAutocomplete(
        in: currentAttributedText,
        range: match.range,
        with: preferredValue
      )
      apply(result.attributedText, cursorPosition: result.cursorPosition, to: textView)
    }

    dismissCompletion()
    refreshCommandArgsHint(in: textView)
    delegate?.composeAutocompleteManager(
      self,
      didInsert: item,
      for: replacedRange,
      activation: activation
    )
  }

  private func apply(_ attributedText: NSAttributedString, cursorPosition: Int, to textView: UITextView) {
    textView.attributedText = attributedText
    textView.selectedRange = NSRange(location: cursorPosition, length: 0)
    textView.resetTypingAttributesToDefault()
  }

  private func replaceMentionResult(
    _ item: MentionCompletionItem,
    in attributedText: NSAttributedString,
    range: NSRange,
    mentionText: String,
    trailingText: String = " "
  ) -> (newAttributedText: NSAttributedString, newCursorPosition: Int) {
    switch item {
    case let .user(user):
      mentionDetector.replaceMention(
        in: attributedText,
        range: range,
        with: mentionText,
        userId: user.userInfo.user.id,
        trailingText: trailingText,
        mentionAttributes: mentionAttributes(for: textView),
        trailingAttributes: baseTextAttributes(for: textView)
      )
    case let .group(group):
      mentionDetector.replaceGroupMention(
        in: attributedText,
        range: range,
        with: mentionText,
        groupId: group.id,
        trailingText: trailingText,
        mentionAttributes: mentionAttributes(for: textView),
        trailingAttributes: baseTextAttributes(for: textView)
      )
    case let .agent(agent):
      mentionDetector.replaceMention(
        in: attributedText,
        range: range,
        with: mentionText,
        userId: agent.botUserId,
        agentId: agent.id,
        trailingText: trailingText,
        mentionAttributes: mentionAttributes(for: textView),
        trailingAttributes: baseTextAttributes(for: textView)
      )
    }
  }

  func prepareSemanticEntitiesForEdit(
    in textView: UITextView,
    changeRange: NSRange
  ) -> Bool {
    let attributedText = textView.attributedText ?? NSAttributedString()
    let mentionRanges = Self.removeMentionOnEditEnabled
      ? ComposeEntityEditing.affectedMentionRanges(in: attributedText, changeRange: changeRange)
      : []
    let commandRanges = ComposeEntityEditing.affectedBotCommandRanges(
      in: attributedText,
      changeRange: changeRange
    )
    guard !mentionRanges.isEmpty || !commandRanges.isEmpty else { return false }

    textView.textStorage.beginEditing()
    ComposeEntityEditing.stripMentions(
      in: textView.textStorage,
      ranges: mentionRanges,
      textColor: UIColor.label
    )
    ComposeEntityEditing.stripBotCommands(
      in: textView.textStorage,
      ranges: commandRanges,
      textColor: UIColor.label
    )
    textView.textStorage.endEditing()
    textView.resetTypingAttributesToDefault()

    suppressMentionDetection = !mentionRanges.isEmpty
    dismissCompletion()
    return true
  }

  func handleAutoPickIfNeeded(
    in textView: UITextView,
    changeRange: NSRange,
    replacementText text: String
  ) -> Bool {
    guard Self.autoPickExactMentionEnabled,
          let match = viewModel.match,
          match.kind == .mention,
          viewModel.items.count == 1,
          let item = viewModel.items.first,
          case let .mention(mention) = item.payload,
          text.count == 1,
          let scalar = text.unicodeScalars.first,
          CharacterSet.whitespaces.union(CharacterSet(charactersIn: ".,!?;:")).contains(scalar),
          changeRange.location == NSMaxRange(match.range),
          MentionCompletionViewModel.query(match.query, exactlyMatches: mention),
          detectMatchAtCursor(in: textView) == match
    else {
      return false
    }

    let currentAttributedText = textView.attributedText ?? NSAttributedString()
    let result = replaceMentionResult(
      mention,
      in: currentAttributedText,
      range: match.range,
      mentionText: mentionViewModel.mentionText(for: mention),
      trailingText: text
    )
    apply(result.newAttributedText, cursorPosition: result.newCursorPosition, to: textView)
    dismissCompletion()
    delegate?.composeAutocompleteManager(
      self,
      didInsert: item,
      for: match.range,
      activation: .completionOnly
    )
    return true
  }

  private func threadLinkAttributes(for textView: UITextView) -> [NSAttributedString.Key: Any] {
    var attributes = baseTextAttributes(for: textView)
    attributes[.foregroundColor] = linkColor(for: textView)
    return attributes
  }

  private func mentionAttributes(for textView: UITextView?) -> [NSAttributedString.Key: Any] {
    guard let textView else { return [:] }
    var attributes = baseTextAttributes(for: textView)
    attributes[.foregroundColor] = linkColor(for: textView)
    return attributes
  }

  private func baseTextAttributes(for textView: UITextView?) -> [NSAttributedString.Key: Any] {
    [
      .font: textView?.font ?? UIFont.systemFont(ofSize: 17),
      .foregroundColor: UIColor.label,
    ]
  }

  private func linkColor(for textView: UITextView) -> UIColor {
    (textView as? ComposeTextView)?.composeView?.linkColor
      ?? textView.tintColor
      ?? ThemeManager.shared.selected.accent
  }

  private static func autocompleteItem(for mention: MentionCompletionItem) -> ComposeAutocompleteItem {
    ComposeAutocompleteItem(
      id: "mention-\(mention.id)",
      kind: .mention,
      title: mention.title,
      subtitle: mention.subtitle,
      symbol: mention.group == nil ? nil : "person.2.fill",
      avatarUserInfo: mention.userInfo,
      payload: .mention(mention)
    )
  }

  private static func autocompleteItem(for suggestion: ComposeCommandSuggestion) -> ComposeAutocompleteItem {
    switch suggestion {
      case let .bot(command):
        let botLabel = command.isAmbiguous ? (command.botLabel ?? command.botDisplayName) : nil
        let subtitle = [botLabel, command.description]
          .compactMap { value in value?.isEmpty == false ? value : nil }
          .joined(separator: " · ")
        return ComposeAutocompleteItem(
          id: "command-\(suggestion.id)",
          kind: .command,
          title: Self.commandTitle(command.command, hint: command.argsHint),
          subtitle: subtitle,
          avatarUserInfo: command.botUserInfo,
          payload: .command(command)
        )
      case let .inline(command):
        return ComposeAutocompleteItem(
          id: "command-\(suggestion.id)",
          kind: .command,
          title: Self.commandTitle(command.command, hint: command.argsHint),
          subtitle: command.description,
          showsAppIcon: true,
          payload: .inlineCommand(command)
        )
    }
  }

  /// `/queue <instruction>`: the hint tells people the command wants more before they pick it.
  private static func commandTitle(_ command: String, hint: ComposeCommandArgsHint?) -> String {
    guard let hint else { return "/\(command)" }
    return "/\(command) \(hint.text)"
  }
}

extension ComposeAutocompleteManager: ComposeAutocompleteCompletionDelegate {
  func autocompleteCompletion(
    _ view: ComposeAutocompleteCompletionView,
    didSelect item: ComposeAutocompleteItem,
    activation: ComposeAutocompleteSelectionActivation
  ) {
    guard let textView else { return }
    replaceAutocomplete(in: textView, with: item, activation: activation)
  }
}

extension ComposeView {
  func setupAutocompleteManager() {
    if let autocompleteManager {
      autocompleteManager.configure(spaceId: spaceId)
      return
    }

    guard let peerId,
          let chatId,
          let parentView = superview
    else {
      return
    }

    autocompleteManager = ComposeAutocompleteManager(
      database: AppDatabase.shared,
      chatId: chatId,
      peerId: peerId,
      spaceId: spaceId
    )
    autocompleteManager?.delegate = self
    autocompleteManager?.attachTo(
      textView: textView,
      anchorView: composeAndButtonContainer,
      parentView: parentView
    )
  }
}

extension ComposeView: ComposeAutocompleteManagerDelegate {
  func composeAutocompleteManager(
    _ manager: ComposeAutocompleteManager,
    didInsert item: ComposeAutocompleteItem,
    for range: NSRange,
    activation: ComposeAutocompleteSelectionActivation
  ) {
    switch item.payload {
    // Commands that take arguments stay in compose, with their hint after the caret.
    case let .command(command) where activation == .primary && command.argsHint == nil:
      sendMessage()
    case let .inlineCommand(command) where activation == .primary && command.argsHint == nil:
      performInlineCommand(command.action)
    case .command, .inlineCommand, .mention, .thread, .externalResource, .emoji:
      // Inserting text programmatically skips textViewDidChange; a leading
      // agent mention switches Compose to the agent card here.
      updateAgentDraftTarget()
      updateHeight()
      draftManager.invalidateLoadedEntities()
    }
  }
}
