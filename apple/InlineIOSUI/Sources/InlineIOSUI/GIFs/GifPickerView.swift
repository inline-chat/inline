#if os(iOS)
import Combine
import InlineKit
import InlineUI
import UIKit

/// What someone can do with a GIF in a picker.
@MainActor
public struct GifPickerActions {
  /// `silently` is for sending without a sound.
  public var send: (PickableGif, _ silently: Bool) -> Void
  /// Shows what became of a change that takes a while.
  public var notice: (GifNotice) -> Void
  /// Opens the search. Nil in the search itself.
  public var search: (() -> Void)?

  public init(
    send: @escaping (PickableGif, Bool) -> Void, notice: @escaping (GifNotice) -> Void, search: (() -> Void)?
  ) {
    self.send = send
    self.notice = notice
    self.search = search
  }
}

/// The user's own GIFs, Inline's and, unless they turned it off, KLIPY's.
@MainActor
public final class GifPickerView: UIView {
  public var query: String {
    get { model.query }
    set { model.query = newValue }
  }

  /// Follows what is searched, for a search field outside this view.
  var onSearchPrompt: ((String) -> Void)? { didSet { onSearchPrompt?(model.searchPrompt) } }

  private let model = GifPickerModel()
  private let actions: GifPickerActions
  private let gridLayout = GifCollectionLayout()
  private lazy var collection = UICollectionView(frame: .zero, collectionViewLayout: gridLayout)
  private let search = GifSearchButton()
  private let note = GifPickerNote()
  private let emptyLabel = UILabel()
  private let emptyButton = UIButton(configuration: .tinted())
  private let spinner = UIActivityIndicatorView(style: .medium)
  private var sections: [GifPickerSection] = []
  /// The words `sections` are for.
  private var words = ""
  private var observer: AnyCancellable?

  private static let searchHeight: CGFloat = 52
  private static let metrics = GifGrid.Metrics(rowHeight: 104, spacing: 4, inset: 12, headerHeight: 32)

  public init(actions: GifPickerActions) {
    self.actions = actions
    super.init(frame: .zero)
    setup()
    observer = model.objectWillChange.receive(on: DispatchQueue.main)
      .sink { [weak self] _ in MainActor.assumeIsolated { self?.update() } }
    update()
  }

  @available(*, unavailable)
  required init?(coder _: NSCoder) { fatalError() }

  private func setup() {
    collection.backgroundColor = .clear
    collection.alwaysBounceVertical = true
    collection.keyboardDismissMode = .onDrag
    collection.dataSource = self
    collection.delegate = self
    collection.register(GifCell.self, forCellWithReuseIdentifier: GifCell.identifier)
    collection.register(
      GifHeader.self, forSupplementaryViewOfKind: GifCollectionLayout.headerKind, withReuseIdentifier: GifHeader.identifier
    )
    note.onPress = { [weak self] in
      guard let model = self?.model else { return }
      if model.note == .offersKlipy { model.turnOnKlipy() } else { model.tryAgain() }
    }
    collection.addSubview(note)
    addSubview(collection)

    if let open = actions.search {
      search.addAction(UIAction { _ in open() }, for: .touchUpInside)
      addSubview(search)
    }

    emptyLabel.font = .preferredFont(forTextStyle: .subheadline)
    emptyLabel.textColor = .secondaryLabel
    emptyLabel.textAlignment = .center
    emptyLabel.numberOfLines = 0
    addSubview(emptyLabel)
    emptyButton.configuration?.title = String(localized: "Try Again")
    emptyButton.configuration?.cornerStyle = .capsule
    emptyButton.addAction(UIAction { [weak self] _ in self?.model.tryAgain() }, for: .primaryActionTriggered)
    addSubview(emptyButton)
    addSubview(spinner)
  }

  override public func layoutSubviews() {
    super.layoutSubviews()
    let bar = actions.search == nil ? 0 : Self.searchHeight
    search.frame = CGRect(x: 12, y: 8, width: max(0, bounds.width - 24), height: 36)
    collection.frame = CGRect(x: 0, y: bar, width: bounds.width, height: max(0, bounds.height - bar))
    collection.contentInset.bottom = safeAreaInsets.bottom
    arrange()

    let width = max(0, bounds.width - 64)
    let height = emptyLabel.sizeThatFits(CGSize(width: width, height: .greatestFiniteMagnitude)).height
    let button = emptyButton.isHidden ? .zero : emptyButton.intrinsicContentSize
    let free = collection.frame.height - safeAreaInsets.bottom - note.height(for: bounds.width)
    let top = bar + max(12, (free - height - (button.height > 0 ? button.height + 12 : 0)) / 2)
    emptyLabel.frame = CGRect(x: 32, y: top, width: width, height: height)
    emptyButton.frame = CGRect(
      x: (bounds.width - button.width) / 2, y: top + height + 12, width: button.width, height: button.height
    )
    spinner.center = CGPoint(x: bounds.midX, y: bar + free / 2)
  }

  /// Places the GIFs, and the note after them or at the bottom.
  private func arrange() {
    guard bounds.width > 0 else { return }
    var metrics = Self.metrics
    metrics.footerHeight = note.height(for: bounds.width)
    let grid = GifGrid(sections.map { $0.gifs.map(\.shape) }, width: bounds.width, metrics: metrics)
    gridLayout.show(grid)
    let lowest = collection.frame.height - safeAreaInsets.bottom - metrics.footerHeight
    note.frame = CGRect(x: 0, y: max(grid.footer.minY, lowest), width: bounds.width, height: metrics.footerHeight)
  }

  override public func safeAreaInsetsDidChange() {
    super.safeAreaInsetsDidChange()
    setNeedsLayout()
  }

  // MARK: Contents

  private func update() {
    search.show(model.searchPrompt)
    onSearchPrompt?(model.searchPrompt)
    note.show(model.note)
    if let added = model.sections.gifs(addedTo: sections) {
      UIView.performWithoutAnimation {
        collection.performBatchUpdates {
          sections = model.sections
          arrange()
          collection.insertItems(at: added)
        }
      }
    } else if model.sections != sections {
      sections = model.sections
      collection.reloadData()
      arrange()
    }
    // Results for other words start at the top. More of the same ones, or a GIF just saved, don't move them.
    if model.shownWords != words {
      words = model.shownWords
      scrollToTop()
    }
    let isEmpty = sections.isEmpty
    if isEmpty, model.isLoading { spinner.startAnimating() } else { spinner.stopAnimating() }
    emptyLabel.text = model.emptyText
    emptyLabel.isHidden = !isEmpty || model.isLoading
    emptyButton.isHidden = !isEmpty || model.isLoading || !model.canTryAgain
    setNeedsLayout()
    loadMoreIfNeeded()
  }

  private func scrollToTop() {
    collection.setContentOffset(CGPoint(x: 0, y: -collection.adjustedContentInset.top), animated: false)
  }

  private func loadMoreIfNeeded() {
    let height = collection.bounds.height
    guard height > 0, gridLayout.grid.size.height - collection.bounds.maxY < height else { return }
    model.loadMore()
  }

  private func gif(at path: IndexPath) -> PickableGif? {
    guard sections.indices.contains(path.section), sections[path.section].gifs.indices.contains(path.item) else { return nil }
    return sections[path.section].gifs[path.item]
  }

  private func send(_ gif: PickableGif, silently: Bool) {
    model.noteSent(gif)
    actions.send(gif, silently)
  }
}

extension GifPickerView: UICollectionViewDataSource, UICollectionViewDelegate {
  public func numberOfSections(in _: UICollectionView) -> Int { sections.count }

  public func collectionView(_: UICollectionView, numberOfItemsInSection section: Int) -> Int { sections[section].gifs.count }

  public func collectionView(_ view: UICollectionView, cellForItemAt path: IndexPath) -> UICollectionViewCell {
    let cell = view.dequeueReusableCell(withReuseIdentifier: GifCell.identifier, for: path)
    (cell as? GifCell)?.show(gif(at: path))
    return cell
  }

  public func collectionView(
    _ view: UICollectionView, viewForSupplementaryElementOfKind kind: String, at path: IndexPath
  ) -> UICollectionReusableView {
    let header = view.dequeueReusableSupplementaryView(ofKind: kind, withReuseIdentifier: GifHeader.identifier, for: path)
    if let header = header as? GifHeader, sections.indices.contains(path.section) {
      let section = sections[path.section]
      header.show(section, inset: Self.metrics.inset) { [weak self] in
        self?.model.toggleAll(of: section.kind)
        self?.scrollToTop()
      }
    }
    return header
  }

  public func collectionView(_: UICollectionView, willDisplay cell: UICollectionViewCell, forItemAt _: IndexPath) {
    (cell as? GifCell)?.isOnScreen = true
  }

  public func collectionView(_: UICollectionView, didEndDisplaying cell: UICollectionViewCell, forItemAt _: IndexPath) {
    (cell as? GifCell)?.isOnScreen = false
  }

  public func collectionView(_: UICollectionView, didSelectItemAt path: IndexPath) {
    if let gif = gif(at: path) { send(gif, silently: false) }
  }

  public func scrollViewDidScroll(_: UIScrollView) { loadMoreIfNeeded() }

  public func collectionView(
    _: UICollectionView, contextMenuConfigurationForItemsAt paths: [IndexPath], point _: CGPoint
  ) -> UIContextMenuConfiguration? {
    guard let gif = paths.first.flatMap(gif(at:)) else { return nil }
    return UIContextMenuConfiguration(
      identifier: nil, previewProvider: { GifPreviewController(gif) },
      actionProvider: { [weak self] _ in
        guard let self else { return nil }
        let silent = UIAction(
          title: String(localized: "Send Without Notification"), image: UIImage(systemName: "bell.slash")
        ) { [weak self] _ in self?.send(gif, silently: true) }
        return UIMenu(children: [silent] + GifMenu.elements(for: gif, notice: actions.notice))
      }
    )
  }
}

/// Finds a GIF by words.
@MainActor
public final class GifSearchController: UIViewController, UISearchBarDelegate {
  private let bar = UISearchBar()
  private let picker: GifPickerView

  public init(actions: GifPickerActions) {
    picker = GifPickerView(actions: actions)
    super.init(nibName: nil, bundle: nil)
  }

  @available(*, unavailable)
  required init?(coder _: NSCoder) { fatalError() }

  override public func viewDidLoad() {
    super.viewDidLoad()
    view.backgroundColor = .systemBackground
    bar.searchBarStyle = .minimal
    bar.showsCancelButton = true
    bar.delegate = self
    picker.onSearchPrompt = { [bar] in bar.placeholder = $0 }
    [bar, picker].forEach {
      $0.translatesAutoresizingMaskIntoConstraints = false
      view.addSubview($0)
    }
    NSLayoutConstraint.activate([
      bar.topAnchor.constraint(equalTo: view.safeAreaLayoutGuide.topAnchor, constant: 8),
      bar.leadingAnchor.constraint(equalTo: view.leadingAnchor, constant: 4),
      bar.trailingAnchor.constraint(equalTo: view.trailingAnchor, constant: -4),
      picker.topAnchor.constraint(equalTo: bar.bottomAnchor),
      picker.leadingAnchor.constraint(equalTo: view.leadingAnchor),
      picker.trailingAnchor.constraint(equalTo: view.trailingAnchor),
      picker.bottomAnchor.constraint(equalTo: view.keyboardLayoutGuide.topAnchor),
    ])
  }

  override public func viewWillAppear(_ animated: Bool) {
    super.viewWillAppear(animated)
    bar.becomeFirstResponder()
  }

  public func searchBar(_: UISearchBar, textDidChange text: String) { picker.query = text }
  public func searchBarSearchButtonClicked(_ bar: UISearchBar) { bar.resignFirstResponder() }
  public func searchBarCancelButtonClicked(_: UISearchBar) { dismiss(animated: true) }
}
#endif
