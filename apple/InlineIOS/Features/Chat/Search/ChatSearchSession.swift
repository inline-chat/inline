import InlineKit
import InlineSearch
import Observation
import UIKit

/// One search inside a chat, from opening its field to closing it: the shared search model, the
/// field in the composer's place and the list of matches over the messages.
///
/// The matches show while the field is in use. Choosing one, or stepping older or newer, hides them
/// and shows that message in the chat; the field brings them back.
@MainActor
final class ChatSearchSession {
  let bar = ChatSearchBarView()
  let results: ChatSearchResultsView
  /// The matches came or went.
  var onShowsResultsChange: ((Bool) -> Void)?

  private let model: InChatSearchViewModel
  private let state = InChatSearchBarState()
  private var isEnded = false
  private var showsResults = false

  var collapsedMaxId: Int64? {
    get { model.collapsedMaxId }
    set { model.collapsedMaxId = newValue }
  }

  init(
    model: InChatSearchViewModel, background: UIColor,
    jump: @escaping (Int64) -> Void, onClose: @escaping () -> Void
  ) {
    self.model = model
    results = ChatSearchResultsView(model: model, background: background)
    results.isHidden = true

    state.jump = { jump($0.messageId) }
    model.onSelect = { [weak state] in state?.show($0) }
    results.onChoose = { [weak self] messageId in
      guard let self, model.select(messageId: messageId) else { return }
      showInChat()
    }
    bar.onQueryChange = { [weak self] in self?.setQuery($0) }
    bar.onFocus = { [weak self] in
      guard let self, !model.query.isEmpty else { return }
      state.setShowsResults(true)
    }
    bar.onOlder = { [weak self] in
      self?.model.goOlder()
      self?.showInChat()
    }
    bar.onNewer = { [weak self] in
      self?.model.goNewer()
      self?.showInChat()
    }
    bar.onClose = onClose
    observe()
  }

  func end() {
    isEnded = true
    model.dispose()
    bar.unfocus()
  }

  private func setQuery(_ text: String) {
    let previous = model.query
    model.setQuery(text)
    // Spaces at either end do not change the query or its results.
    guard model.query != previous else { return }
    state.queryChanged(isEmpty: model.query.isEmpty)
  }

  /// The message has the whole chat to itself: the list and the keyboard go away.
  private func showInChat() {
    bar.unfocus()
    state.setShowsResults(false)
  }

  /// Draws what the model says now, and again after anything it read changes.
  private func observe() {
    guard !isEnded else { return }
    withObservationTracking {
      render()
    } onChange: { [weak self] in
      Task { @MainActor in self?.observe() }
    }
  }

  private func render() {
    bar.update(ChatSearchBarView.State(
      counter: state.showsResults ? model.resultsText : model.counterText,
      isBusy: model.isSearching || model.isCounting,
      canGoOlder: model.canGoOlder,
      canGoNewer: model.canGoNewer
    ))
    results.render()
    guard showsResults != state.showsResults else { return }
    showsResults = state.showsResults
    onShowsResultsChange?(showsResults)
    if showsResults { results.revealCurrentMatch() }
  }
}
