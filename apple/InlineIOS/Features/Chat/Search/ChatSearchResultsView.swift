import InlineKit
import InlineSearch
import InlineUI
import SwiftUI
import UIKit

/// Every match in the chat as a message preview, newest first, over the messages.
final class ChatSearchResultsView: UIView {
  var onChoose: ((Int64) -> Void)?

  private let model: InChatSearchViewModel
  private let tableView = UITableView(frame: .zero, style: .plain)
  private lazy var dataSource = UITableViewDiffableDataSource<Int, Int64>(tableView: tableView) {
    [weak self] tableView, indexPath, messageId in
    let cell = tableView.dequeueReusableCell(withIdentifier: "result", for: indexPath)
    self?.configure(cell, messageId: messageId)
    return cell
  }

  private var hits: [Int64: InChatSearchHit] = [:]
  private var shownMatches: [InChatSearchHit] = []
  private var shownQuery = ""
  private var shownCurrentId: Int64?
  private var placeholder: Placeholder?
  private var placeholderView: (UIView & UIContentView)?
  private let placeholderArea = UILayoutGuide()
  private lazy var placeholderBottom = placeholderArea.bottomAnchor.constraint(equalTo: bottomAnchor)

  private enum Placeholder: Equatable {
    case searching
    case noResults
    case failed
  }

  init(model: InChatSearchViewModel, background: UIColor) {
    self.model = model
    super.init(frame: .zero)
    translatesAutoresizingMaskIntoConstraints = false
    backgroundColor = background

    tableView.translatesAutoresizingMaskIntoConstraints = false
    tableView.backgroundColor = .clear
    tableView.register(UITableViewCell.self, forCellReuseIdentifier: "result")
    tableView.delegate = self
    tableView.keyboardDismissMode = .onDrag
    tableView.rowHeight = UITableView.automaticDimension
    tableView.estimatedRowHeight = 64
    tableView.separatorInset = UIEdgeInsets(top: 0, left: 58, bottom: 0, right: 0)
    tableView.accessibilityIdentifier = "chatSearchResults"
    addSubview(tableView)
    addLayoutGuide(placeholderArea)
    NSLayoutConstraint.activate([
      tableView.topAnchor.constraint(equalTo: topAnchor),
      tableView.bottomAnchor.constraint(equalTo: bottomAnchor),
      tableView.leadingAnchor.constraint(equalTo: leadingAnchor),
      tableView.trailingAnchor.constraint(equalTo: trailingAnchor),
      placeholderArea.topAnchor.constraint(equalTo: safeAreaLayoutGuide.topAnchor),
      placeholderArea.leadingAnchor.constraint(equalTo: safeAreaLayoutGuide.leadingAnchor),
      placeholderArea.trailingAnchor.constraint(equalTo: safeAreaLayoutGuide.trailingAnchor),
      placeholderBottom,
    ])
  }

  @available(*, unavailable)
  required init?(coder _: NSCoder) {
    fatalError("init(coder:) has not been implemented")
  }

  /// The part of the bottom the search bar and the keyboard cover.
  func setBottomInset(_ inset: CGFloat) {
    let extra = max(0, inset - safeAreaInsets.bottom)
    if tableView.contentInset.bottom != extra {
      tableView.contentInset.bottom = extra
      tableView.verticalScrollIndicatorInsets.bottom = extra
    }
    if placeholderBottom.constant != -inset { placeholderBottom.constant = -inset }
  }

  /// Reads the model; the session calls it whenever something it read changes.
  func render() {
    let matches = model.matches
    let query = model.query
    let currentId = model.currentMessageId
    updateFooter(isLoadingMore: model.isLoadingMore, remoteFailed: model.remoteFailed)
    if matches.isEmpty {
      show(placeholder: model.isSearching ? .searching : model.remoteFailed ? .failed : .noResults)
    } else {
      show(placeholder: nil)
    }
    guard matches != shownMatches || query != shownQuery || currentId != shownCurrentId else { return }

    let isNewQuery = query != shownQuery
    let previous = hits
    shownMatches = matches
    hits = Dictionary(uniqueKeysWithValues: matches.map { ($0.messageId, $0) })
    var snapshot = NSDiffableDataSourceSnapshot<Int, Int64>()
    snapshot.appendSections([0])
    snapshot.appendItems(matches.map(\.messageId))
    let changed = matches.filter { hit in
      guard let old = previous[hit.messageId] else { return false }
      return isNewQuery || old != hit || hit.messageId == currentId || hit.messageId == shownCurrentId
    }
    snapshot.reconfigureItems(changed.map(\.messageId))
    shownQuery = query
    shownCurrentId = currentId
    dataSource.apply(snapshot, animatingDifferences: false)
    if isNewQuery, !matches.isEmpty {
      tableView.setContentOffset(CGPoint(x: 0, y: -tableView.adjustedContentInset.top), animated: false)
    }
  }

  /// Coming back to the list lands on the match shown in the chat.
  func revealCurrentMatch() {
    guard let currentId = model.currentMessageId, let indexPath = dataSource.indexPath(for: currentId) else { return }
    tableView.layoutIfNeeded()
    guard tableView.indexPathsForVisibleRows?.contains(indexPath) != true else { return }
    tableView.scrollToRow(at: indexPath, at: .middle, animated: false)
  }

  private func configure(_ cell: UITableViewCell, messageId: Int64) {
    guard let hit = hits[messageId] else { return }
    let query = model.query
    let snippet = model.snippet(for: hit)
    cell.contentConfiguration = UIHostingConfiguration {
      ChatSearchResultRow(hit: hit, snippet: snippet, query: query)
    }
    .margins(.horizontal, 14)
    .margins(.vertical, 9)
    var background = UIBackgroundConfiguration.listCell()
    background.backgroundColor = messageId == model.currentMessageId ? .tertiarySystemFill : .clear
    cell.backgroundConfiguration = background
    cell.accessibilityTraits = messageId == model.currentMessageId ? [.button, .selected] : .button
  }

  // MARK: Placeholder and footer

  private func show(placeholder: Placeholder?) {
    guard self.placeholder != placeholder else { return }
    self.placeholder = placeholder
    guard let placeholder else {
      placeholderView?.removeFromSuperview()
      placeholderView = nil
      return
    }
    let configuration: any UIContentConfiguration
    switch placeholder {
      case .searching:
        configuration = UIContentUnavailableConfiguration.loading()
      case .noResults:
        var content = UIContentUnavailableConfiguration.empty()
        content.image = UIImage(systemName: "magnifyingglass")
        content.text = String(localized: "No messages found")
        configuration = content
      case .failed:
        var content = UIContentUnavailableConfiguration.empty()
        content.text = String(localized: "Couldn’t search older messages.")
        content.button = .borderless()
        content.button.title = String(localized: "Retry")
        content.buttonProperties.primaryAction = UIAction { [weak self] _ in self?.model.retry() }
        configuration = content
    }
    if let placeholderView {
      placeholderView.configuration = configuration
      return
    }
    let view = configuration.makeContentView()
    view.translatesAutoresizingMaskIntoConstraints = false
    addSubview(view)
    NSLayoutConstraint.activate([
      view.topAnchor.constraint(equalTo: placeholderArea.topAnchor),
      view.bottomAnchor.constraint(equalTo: placeholderArea.bottomAnchor),
      view.leadingAnchor.constraint(equalTo: placeholderArea.leadingAnchor),
      view.trailingAnchor.constraint(equalTo: placeholderArea.trailingAnchor),
    ])
    placeholderView = view
  }

  private enum Footer { case none, loading, failed }
  private var footer = Footer.none

  private func updateFooter(isLoadingMore: Bool, remoteFailed: Bool) {
    let next: Footer = model.matches.isEmpty ? .none : isLoadingMore ? .loading : remoteFailed ? .failed : .none
    guard next != footer else { return }
    footer = next
    switch next {
      case .none:
        tableView.tableFooterView = nil
      case .loading:
        let spinner = UIActivityIndicatorView(style: .medium)
        spinner.startAnimating()
        spinner.frame.size.height = 44
        tableView.tableFooterView = spinner
      case .failed:
        var configuration = UIButton.Configuration.plain()
        configuration.title = String(localized: "Couldn’t search older messages.")
        configuration.subtitle = String(localized: "Retry")
        configuration.titleAlignment = .center
        let button = UIButton(configuration: configuration, primaryAction: UIAction { [weak self] _ in
          self?.model.retry()
        })
        button.frame.size.height = 64
        tableView.tableFooterView = button
    }
  }
}

extension ChatSearchResultsView: UITableViewDelegate {
  func tableView(_ tableView: UITableView, didSelectRowAt indexPath: IndexPath) {
    tableView.deselectRow(at: indexPath, animated: true)
    guard let messageId = dataSource.itemIdentifier(for: indexPath) else { return }
    onChoose?(messageId)
  }

  func tableView(_: UITableView, willDisplay _: UITableViewCell, forRowAt indexPath: IndexPath) {
    guard let messageId = dataSource.itemIdentifier(for: indexPath), let hit = hits[messageId] else { return }
    model.loadMoreIfNeeded(after: hit)
  }
}

private struct ChatSearchResultRow: View {
  let hit: InChatSearchHit
  let snippet: String
  let query: String

  var body: some View {
    HStack(alignment: .top, spacing: 10) {
      if let sender = hit.sender {
        UserAvatar(user: sender, size: 34)
      } else {
        Circle().fill(.quaternary).frame(width: 34, height: 34)
      }
      VStack(alignment: .leading, spacing: 2) {
        HStack(alignment: .firstTextBaseline, spacing: 8) {
          Text(hit.senderName)
            .font(.body)
            .lineLimit(1)
            .frame(maxWidth: .infinity, alignment: .leading)
          Text(InChatSearchDate.format(hit.date))
            .font(.caption2)
            .foregroundStyle(.secondary)
        }
        Text(InChatSearchSnippet.attributed(snippet, query: query))
          .font(.subheadline)
          .foregroundStyle(.secondary)
          .lineLimit(2)
      }
    }
    .accessibilityElement(children: .combine)
  }
}
