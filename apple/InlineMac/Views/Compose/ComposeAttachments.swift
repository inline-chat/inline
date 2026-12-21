import AppKit
import InlineKit
import QuartzCore

final class ComposeAttachments: NSView {
  private weak var compose: (any ComposeAttachmentOwner)?

  private var attachments: [String: ImageAttachmentView] = [:]
  private var videoAttachments: [String: VideoAttachmentView] = [:]
  private var documentModels: [String: DocumentAttachmentModel] = [:]
  private var orderedDocumentIds: [String] = [] {
    didSet { reportStagedChange() }
  }
  private var orderedMediaIds: [String] = [] {
    didSet { reportStagedChange() }
  }
  private var reportedHasAttachments = false

  var hasAttachments: Bool {
    !orderedMediaIds.isEmpty || !orderedDocumentIds.isEmpty
  }

  private func reportStagedChange() {
    let hasAttachments = hasAttachments
    guard hasAttachments != reportedHasAttachments else { return }
    reportedHasAttachments = hasAttachments
    compose?.composeAttachmentsDidChangeStaged(hasAttachments)
  }

  /// Removes the trailing media item, or else the trailing document, through
  /// the owner so the draft is updated too. Returns false when nothing is staged.
  @discardableResult
  func removeLastAttachment() -> Bool {
    if let id = orderedMediaIds.last {
      if mediaMeta[id]?.kind == .video {
        compose?.removeVideo(id)
      } else {
        compose?.removeImage(id)
      }
      return true
    }
    if let id = orderedDocumentIds.last {
      compose?.removeFile(id)
      return true
    }
    return false
  }
  private var mediaMeta: [String: MediaMeta] = [:]
  /// Reads what Send as Original would send for each ready photo, video or image file, for its menu.
  private var originalSummaryTasks: [String: Task<Void, Never>] = [:]
  /// Send as Original for image and video files in the file list, checked: choosing it switches
  /// the file back to a compressed photo or video.
  private var documentOriginalOptions: [String: SendAsOriginalOption] = [:]

  private enum MediaSection {
    case media
  }

  private enum DocumentSection {
    case documents
  }

  private var mediaDataSource: NSCollectionViewDiffableDataSource<MediaSection, String>!
  private var documentDataSource: NSCollectionViewDiffableDataSource<DocumentSection, String>!
  private var pendingMediaInsertionIds: Set<String> = []
  private var pendingDocumentInsertionIds: Set<String> = []
  private var horizontalContentInset: CGFloat = 0 {
    didSet {
      updateHorizontalInsets()
    }
  }

  private let mediaScrollView: NSScrollView
  private let mediaCollectionView: NSCollectionView
  private let mediaLayout: NSCollectionViewFlowLayout
  private let documentScrollView: NSScrollView
  private let documentCollectionView: NSCollectionView
  private let documentLayout: NSCollectionViewFlowLayout

  private let maxAttachmentWidth: CGFloat = 180
  private let minAttachmentWidth: CGFloat = 60
  private let maxDocumentViewportHeight = DocumentPresentationPlan.thumbnailSize * 4
    + Theme.composeAttachmentsVPadding * 2

  private var heightConstraint: NSLayoutConstraint!
  private var mediaScrollHeightConstraint: NSLayoutConstraint!
  private var mediaCollectionHeightConstraint: NSLayoutConstraint!
  private var documentScrollHeightConstraint: NSLayoutConstraint!
  private var documentCollectionHeightConstraint: NSLayoutConstraint!
  private var mediaTopConstraint: NSLayoutConstraint!
  private var documentsLeadingConstraint: NSLayoutConstraint!
  private var verticalPadding: CGFloat = Theme.composeAttachmentsVPadding
  private var isExternallyCollapsed = false

  init(frame: NSRect, compose: any ComposeAttachmentOwner) {
    self.compose = compose

    mediaLayout = NSCollectionViewFlowLayout()
    mediaLayout.scrollDirection = .horizontal
    mediaLayout.minimumInteritemSpacing = 8
    mediaLayout.minimumLineSpacing = 8

    mediaCollectionView = NSCollectionView(frame: .zero)
    mediaCollectionView.collectionViewLayout = mediaLayout
    mediaCollectionView.isSelectable = false
    mediaCollectionView.backgroundColors = [.clear]
    mediaCollectionView.translatesAutoresizingMaskIntoConstraints = false

    mediaScrollView = NSScrollView(frame: .zero)
    mediaScrollView.drawsBackground = false
    mediaScrollView.hasHorizontalScroller = true
    mediaScrollView.hasVerticalScroller = false
    mediaScrollView.translatesAutoresizingMaskIntoConstraints = false
    mediaScrollView.scrollerStyle = .overlay
    mediaScrollView.documentView = mediaCollectionView

    documentLayout = NSCollectionViewFlowLayout()
    documentLayout.scrollDirection = .vertical
    documentLayout.minimumInteritemSpacing = 0
    documentLayout.minimumLineSpacing = 0

    documentCollectionView = NSCollectionView(frame: .zero)
    documentCollectionView.collectionViewLayout = documentLayout
    documentCollectionView.isSelectable = false
    documentCollectionView.backgroundColors = [.clear]
    documentCollectionView.translatesAutoresizingMaskIntoConstraints = false

    documentScrollView = NSScrollView(frame: .zero)
    documentScrollView.drawsBackground = false
    documentScrollView.hasHorizontalScroller = false
    documentScrollView.hasVerticalScroller = true
    documentScrollView.autohidesScrollers = true
    documentScrollView.scrollerStyle = .overlay
    documentScrollView.translatesAutoresizingMaskIntoConstraints = false
    documentScrollView.documentView = documentCollectionView

    super.init(frame: frame)
    setupView()
  }

  @available(*, unavailable)
  required init?(coder: NSCoder) {
    fatalError("init(coder:) has not been implemented")
  }

  // MARK: - Layout / Height

  func getHeight() -> CGFloat {
    guard !isExternallyCollapsed else { return 0 }
    if attachments.isEmpty, documentModels.isEmpty, videoAttachments.isEmpty {
      return 0
    }

    let hasMedia = !(attachments.isEmpty && videoAttachments.isEmpty)
    let mediaHeight = hasMedia ? Theme.composeAttachmentImageHeight + 2 * verticalPadding : 0
    return mediaHeight + documentViewportHeight(hasMedia: hasMedia)
  }

  private func documentContentHeight(hasMedia: Bool) -> CGFloat {
    guard !documentModels.isEmpty else { return 0 }
    let rowsHeight = orderedDocumentIds.reduce(CGFloat.zero) { height, id in
      height + (documentModels[id]?.preferredHeight ?? 0)
    }
    return rowsHeight + (hasMedia ? 0 : 2 * verticalPadding)
  }

  private func documentViewportHeight(hasMedia: Bool) -> CGFloat {
    min(documentContentHeight(hasMedia: hasMedia), maxDocumentViewportHeight)
  }

  public func updateHeight(animated: Bool = false) {
    let newHeight = getHeight()
    let mediaHeight = (isExternallyCollapsed || (attachments.isEmpty && videoAttachments.isEmpty))
      ? 0
      : (Theme.composeAttachmentImageHeight + 2 * verticalPadding)
    let documentContentHeight = isExternallyCollapsed ? 0 : documentContentHeight(hasMedia: mediaHeight > 0)
    let documentViewportHeight = min(documentContentHeight, maxDocumentViewportHeight)

    let applyChanges = {
      self.heightConstraint.constant = newHeight
      self.documentScrollHeightConstraint.constant = documentViewportHeight
      self.documentCollectionHeightConstraint.constant = documentContentHeight
      self.mediaScrollView.isHidden = mediaHeight == 0
      self.documentScrollView.isHidden = self.isExternallyCollapsed || self.documentModels.isEmpty
      self.documentLayout.sectionInset = (!self.isExternallyCollapsed && mediaHeight == 0 && !self.documentModels.isEmpty)
        ? NSEdgeInsets(top: self.verticalPadding, left: 0, bottom: self.verticalPadding, right: 0)
        : .zero
      self.documentLayout.invalidateLayout()
      if mediaHeight == 0 {
        self.resetMediaScrollPosition()
      }
      if documentContentHeight <= documentViewportHeight {
        self.resetDocumentScrollPosition()
      }
    }

    if animated {
      NSAnimationContext.runAnimationGroup { context in
        context.duration = 0.15
        context.allowsImplicitAnimation = true
        applyChanges()
        self.layoutSubtreeIfNeeded()
      }
    } else {
      applyChanges()
    }
  }

  /// Hidden AppKit views keep their active constraints. Collapse the attachment
  /// chain explicitly while voice chrome owns the compose row, then restore the
  /// existing measured height without rebuilding attachment views.
  func setExternallyCollapsed(_ collapsed: Bool) {
    guard isExternallyCollapsed != collapsed else { return }
    isExternallyCollapsed = collapsed
    updateHeight(animated: false)
  }

  private func setupView() {
    clipsToBounds = true

    heightConstraint = heightAnchor.constraint(equalToConstant: getHeight())
    mediaScrollHeightConstraint = mediaScrollView.heightAnchor.constraint(
      equalToConstant: Theme.composeAttachmentImageHeight + 2 * verticalPadding
    )
    documentScrollHeightConstraint = documentScrollView.heightAnchor.constraint(equalToConstant: 0)

    mediaCollectionView.delegate = self
    mediaCollectionView.register(
      AttachmentCollectionItem.self,
      forItemWithIdentifier: AttachmentCollectionItem.identifier
    )
    mediaDataSource = makeMediaDataSource()

    documentCollectionView.delegate = self
    documentCollectionView.register(
      DocumentAttachmentCollectionItem.self,
      forItemWithIdentifier: DocumentAttachmentCollectionItem.identifier
    )
    documentDataSource = makeDocumentDataSource()

    // Pin collection view to the scroll view's content view
    let clipView = mediaScrollView.contentView
    mediaTopConstraint = mediaCollectionView.topAnchor.constraint(
      equalTo: clipView.topAnchor,
      constant: verticalPadding
    )
    // Keep the horizontal viewport and its document at their full row height.
    // The outer attachment strip clips them during compose expansion/collapse;
    // shrinking the viewport itself gives AppKit invalid horizontal item sizes.
    mediaCollectionHeightConstraint = mediaCollectionView.heightAnchor.constraint(
      equalToConstant: Theme.composeAttachmentImageHeight
    )

    let documentClipView = documentScrollView.contentView
    documentCollectionHeightConstraint = documentCollectionView.heightAnchor.constraint(equalToConstant: 0)

    NSLayoutConstraint.activate([
      mediaCollectionView.leadingAnchor.constraint(equalTo: clipView.leadingAnchor),
      mediaTopConstraint,
      mediaCollectionView.widthAnchor.constraint(greaterThanOrEqualTo: clipView.widthAnchor),
      mediaCollectionHeightConstraint,
    ])

    addSubview(mediaScrollView)
    addSubview(documentScrollView)

    documentsLeadingConstraint = documentCollectionView.leadingAnchor.constraint(
      equalTo: documentClipView.leadingAnchor,
      constant: horizontalContentInset
    )

    NSLayoutConstraint.activate([
      heightConstraint,
      mediaScrollHeightConstraint,
      documentScrollHeightConstraint,
      documentCollectionHeightConstraint,

      mediaScrollView.leadingAnchor.constraint(equalTo: leadingAnchor),
      mediaScrollView.trailingAnchor.constraint(equalTo: trailingAnchor),
      mediaScrollView.topAnchor.constraint(equalTo: topAnchor),

      documentsLeadingConstraint,
      documentCollectionView.trailingAnchor.constraint(equalTo: documentClipView.trailingAnchor),
      documentCollectionView.topAnchor.constraint(equalTo: documentClipView.topAnchor),

      documentScrollView.leadingAnchor.constraint(equalTo: leadingAnchor),
      documentScrollView.trailingAnchor.constraint(equalTo: trailingAnchor),
      documentScrollView.bottomAnchor.constraint(equalTo: bottomAnchor),
    ])

    applyMediaSnapshot()
    applyDocumentSnapshot()
    updateHeight(animated: false)
  }

  // MARK: - Media

  public func removeImageView(id: String) {
    guard attachments.removeValue(forKey: id) != nil else { return }
    originalSummaryTasks.removeValue(forKey: id)?.cancel()
    orderedMediaIds.removeAll { $0 == id }
    mediaMeta.removeValue(forKey: id)
    applyMediaSnapshot()
    updateHeight(animated: true)
  }

  /// `media` is the ready photo, or nil while it is still being prepared. A ready photo's menu
  /// offers Send as Original.
  public func addImageView(_ image: NSImage, id: String, media: FileMediaItem? = nil) {
    if attachments[id] != nil { return }
    let aspectRatio = image.size.width / max(image.size.height, 1)
    mediaMeta[id] = .init(kind: .image, aspectRatio: aspectRatio)
    orderedMediaIds.append(id)
    let attachmentView = ImageAttachmentView(
      image: image,
      onRemove: { [weak self] in
        self?.compose?.removeImage(id)
      },
      height: Theme.composeAttachmentImageHeight,
      maxWidth: maxAttachmentWidth,
      minWidth: minAttachmentWidth
    )
    attachmentView.translatesAutoresizingMaskIntoConstraints = false

    attachments[id] = attachmentView
    if let media {
      offerSendAsOriginal(on: attachmentView.originalOption, id: id, media: media)
    }
    applyMediaSnapshot()
    updateHeight(animated: true)
  }

  /// A ready video: its menu offers Send as Original.
  public func addVideoView(_ videoInfo: VideoInfo, id: String) {
    let thumbnail: NSImage? = {
      guard let localPath = videoInfo.thumbnail?.sizes.first?.localPath else { return nil }
      let url = FileHelpers.getLocalCacheDirectory(for: .photos).appendingPathComponent(localPath)
      return NSImage(contentsOf: url)
    }()

    let videoURL: URL? = {
      guard let localPath = videoInfo.video.localPath else { return nil }
      return FileHelpers.getLocalCacheDirectory(for: .videos).appendingPathComponent(localPath)
    }()

    addVideoView(thumbnail: thumbnail, videoURL: videoURL, id: id)
    if let view = videoAttachments[id] {
      offerSendAsOriginal(on: view.originalOption, id: id, media: .video(videoInfo))
    }
  }

  /// Checked for a file, unchecked for a photo or video. Choosing it asks the owner to switch
  /// the item to its other form, which replaces this view.
  private func offerSendAsOriginal(on option: SendAsOriginalOption, id: String, media: FileMediaItem) {
    guard media.canSwitchOriginal else { return }
    option.isOffered = true
    option.isOn = media.isSentAsFile
    option.onChange = { [weak self] in
      self?.compose?.switchOriginal(attachmentId: id)
    }
    originalSummaryTasks[id]?.cancel()
    originalSummaryTasks[id] = Task { [weak self, weak option] in
      let summary = await OriginalMediaStore.summary(for: media)
      guard !Task.isCancelled else { return }
      option?.setSummary(summary)
      self?.originalSummaryTasks.removeValue(forKey: id)
    }
  }

  public func addVideoView(thumbnail: NSImage?, videoURL: URL?, id: String) {
    if videoAttachments[id] != nil { return }

    let aspectRatio: CGFloat
    if let thumb = thumbnail {
      aspectRatio = thumb.size.width / max(thumb.size.height, 1)
    } else {
      aspectRatio = 16.0 / 9.0
    }
    mediaMeta[id] = .init(kind: .video, aspectRatio: aspectRatio)
    orderedMediaIds.append(id)

    let view = VideoAttachmentView(
      thumbnail: thumbnail,
      videoURL: videoURL,
      onRemove: { [weak self] in
        self?.compose?.removeVideo(id)
      },
      height: Theme.composeAttachmentImageHeight,
      maxWidth: maxAttachmentWidth,
      minWidth: minAttachmentWidth
    )

    view.translatesAutoresizingMaskIntoConstraints = false

    videoAttachments[id] = view
    applyMediaSnapshot()
    updateHeight(animated: true)
  }

  public func removeVideoView(id: String) {
    guard videoAttachments.removeValue(forKey: id) != nil else { return }
    originalSummaryTasks.removeValue(forKey: id)?.cancel()
    orderedMediaIds.removeAll { $0 == id }
    mediaMeta.removeValue(forKey: id)
    applyMediaSnapshot()
    updateHeight(animated: true)
  }

  // MARK: - Documents

  public func addPendingDocument(url: URL, id: String) {
    let fileSize = try? url.resourceValues(forKeys: [.fileSizeKey]).fileSize
    addPendingDocument(
      fileName: url.lastPathComponent,
      fileSize: fileSize,
      reservesThumbnailSpace: DocumentThumbnailIntegration.canAttemptGeneration(at: url),
      id: id
    )
  }

  public func addPendingAttachment(id: String) {
    addPendingDocument(
      fileName: "Preparing attachment",
      fileSize: nil,
      reservesThumbnailSpace: false,
      id: id
    )
  }

  public func containsAttachment(id: String) -> Bool {
    attachments[id] != nil || videoAttachments[id] != nil || documentModels[id] != nil
  }

  private func addPendingDocument(
    fileName: String,
    fileSize: Int?,
    reservesThumbnailSpace: Bool,
    id: String
  ) {
    documentModels[id] = .pending(
      PendingDocumentPresentation(
        fileName: fileName,
        fileSize: fileSize,
        reservesThumbnailSpace: reservesThumbnailSpace
      )
    )
    if !orderedDocumentIds.contains(id) {
      orderedDocumentIds.append(id)
    }
    applyDocumentSnapshot(reloading: id)
    updateHeight(animated: true)
  }

  public func addDocumentView(_ documentInfo: DocumentInfo, id: String) {
    documentModels[id] = .ready(documentInfo)
    let media = FileMediaItem.document(documentInfo)
    if media.canSwitchOriginal {
      let option = SendAsOriginalOption()
      offerSendAsOriginal(on: option, id: id, media: media)
      documentOriginalOptions[id] = option
    }
    if !orderedDocumentIds.contains(id) {
      orderedDocumentIds.append(id)
    }
    applyDocumentSnapshot(reloading: id)
    updateHeight(animated: true)
  }

  public func removeDocumentView(id: String) {
    guard documentModels.removeValue(forKey: id) != nil else { return }
    documentOriginalOptions.removeValue(forKey: id)
    originalSummaryTasks.removeValue(forKey: id)?.cancel()
    orderedDocumentIds.removeAll { $0 == id }
    applyDocumentSnapshot()
    updateHeight(animated: true)
  }

  public func clearDocumentViews(animated: Bool = false) {
    documentModels.removeAll()
    documentOriginalOptions.removeAll()
    orderedDocumentIds.removeAll()
    applyDocumentSnapshot()
  }

  // MARK: - Clear

  public func clearViews(animated: Bool = false) {
    attachments.removeAll()
    originalSummaryTasks.values.forEach { $0.cancel() }
    originalSummaryTasks.removeAll()

    videoAttachments.removeAll()
    orderedMediaIds.removeAll()
    mediaMeta.removeAll()

    // Clear documents
    clearDocumentViews(animated: animated)

    applyMediaSnapshot()
    updateHeight(animated: animated)
  }

  // MARK: - Helpers

  private func makeMediaDataSource() -> NSCollectionViewDiffableDataSource<MediaSection, String> {
    NSCollectionViewDiffableDataSource<MediaSection, String>(
      collectionView: mediaCollectionView
    ) { [weak self] collectionView, indexPath, id in
      guard let self else { return nil }
      let item = collectionView.makeItem(
        withIdentifier: AttachmentCollectionItem.identifier,
        for: indexPath
      )

      guard let attachmentItem = item as? AttachmentCollectionItem else { return item }

      if let attachmentView = self.view(for: id) {
        attachmentItem.configure(with: attachmentView)
      } else {
        attachmentItem.configureEmpty()
      }

      return attachmentItem
    }
  }

  private func applyMediaSnapshot() {
    let ids = Set(orderedMediaIds)
    pendingMediaInsertionIds.formIntersection(ids)
    pendingMediaInsertionIds.formUnion(ids.subtracting(mediaDataSource.snapshot().itemIdentifiers))
    var snapshot = NSDiffableDataSourceSnapshot<MediaSection, String>()
    snapshot.appendSections([.media])
    snapshot.appendItems(orderedMediaIds, toSection: .media)
    // Pending imports can remove/reinsert the same ID in one turn. Keep snapshot
    // ownership synchronous; fade displayed items independently of diffable updates.
    mediaScrollView.layoutSubtreeIfNeeded()
    mediaDataSource.apply(snapshot, animatingDifferences: false)
  }

  private func makeDocumentDataSource() -> NSCollectionViewDiffableDataSource<DocumentSection, String> {
    NSCollectionViewDiffableDataSource<DocumentSection, String>(
      collectionView: documentCollectionView
    ) { [weak self] collectionView, indexPath, id in
      guard let self, let model = documentModels[id] else { return nil }
      let item = collectionView.makeItem(
        withIdentifier: DocumentAttachmentCollectionItem.identifier,
        for: indexPath
      )
      guard let documentItem = item as? DocumentAttachmentCollectionItem else { return item }
      documentItem.configure(with: model, originalOption: documentOriginalOptions[id]) { [weak self] in
        self?.compose?.removeFile(id)
      }
      return documentItem
    }
  }

  private func applyDocumentSnapshot(reloading id: String? = nil) {
    let ids = Set(orderedDocumentIds)
    pendingDocumentInsertionIds.formIntersection(ids)
    pendingDocumentInsertionIds.formUnion(ids.subtracting(documentDataSource.snapshot().itemIdentifiers))
    var snapshot = NSDiffableDataSourceSnapshot<DocumentSection, String>()
    snapshot.appendSections([.documents])
    snapshot.appendItems(orderedDocumentIds, toSection: .documents)
    if let id, documentDataSource.snapshot().indexOfItem(id) != nil {
      snapshot.reloadItems([id])
    }
    documentDataSource.apply(snapshot, animatingDifferences: false)
  }

  private func clampedWidth(for aspectRatio: CGFloat) -> CGFloat {
    let calculated = Theme.composeAttachmentImageHeight * aspectRatio
    return min(max(calculated, minAttachmentWidth), maxAttachmentWidth)
  }

  private func updateHorizontalInsets() {
    mediaLayout.sectionInset = NSEdgeInsets(
      top: 0,
      left: horizontalContentInset,
      bottom: 0,
      right: horizontalContentInset
    )
    documentsLeadingConstraint.constant = horizontalContentInset
    mediaLayout.invalidateLayout()
  }

  func setHorizontalContentInset(_ inset: CGFloat) {
    horizontalContentInset = inset
  }

  private func view(for id: String) -> NSView? {
    if let imageView = attachments[id] {
      return imageView
    }
    if let videoView = videoAttachments[id] {
      return videoView
    }
    return nil
  }

  private func resetMediaScrollPosition() {
    let clipView = mediaScrollView.contentView
    clipView.setBoundsOrigin(.zero)
    mediaScrollView.reflectScrolledClipView(clipView)
  }

  private func resetDocumentScrollPosition() {
    let clipView = documentScrollView.contentView
    clipView.setBoundsOrigin(.zero)
    documentScrollView.reflectScrolledClipView(clipView)
  }
}

// MARK: - Collection View

extension ComposeAttachments: NSCollectionViewDelegateFlowLayout {
  func collectionView(
    _ collectionView: NSCollectionView,
    willDisplay item: NSCollectionViewItem,
    forRepresentedObjectAt indexPath: IndexPath
  ) {
    let isInsertion: Bool
    if collectionView === mediaCollectionView {
      isInsertion = mediaDataSource.itemIdentifier(for: indexPath).map {
        pendingMediaInsertionIds.remove($0) != nil
      } ?? false
    } else {
      isInsertion = documentDataSource.itemIdentifier(for: indexPath).map {
        pendingDocumentInsertionIds.remove($0) != nil
      } ?? false
    }
    guard isInsertion, !NSWorkspace.shared.accessibilityDisplayShouldReduceMotion else { return }

    // Animate presentation only. The model remains fully visible if AppKit
    // interrupts the animation, removes the view, or reuses the collection item.
    item.view.wantsLayer = true
    let fade = CABasicAnimation(keyPath: "opacity")
    fade.fromValue = 0
    fade.toValue = 1
    fade.duration = 0.2
    fade.timingFunction = CAMediaTimingFunction(name: .easeOut)
    item.view.layer?.add(fade, forKey: "composeAttachmentInsertion")
  }

  func collectionView(
    _ collectionView: NSCollectionView,
    layout collectionViewLayout: NSCollectionViewLayout,
    sizeForItemAt indexPath: IndexPath
  ) -> NSSize {
    if collectionView === documentCollectionView {
      guard let id = documentDataSource.itemIdentifier(for: indexPath),
            let model = documentModels[id]
      else {
        return NSSize(width: max(0, collectionView.bounds.width), height: Theme.documentViewHeight)
      }
      return NSSize(width: max(0, collectionView.bounds.width), height: model.preferredHeight)
    }

    guard let id = mediaDataSource.itemIdentifier(for: indexPath) else {
      return NSSize(width: minAttachmentWidth, height: Theme.composeAttachmentImageHeight)
    }
    let aspect = mediaMeta[id]?.aspectRatio ?? 1.0
    let width = clampedWidth(for: aspect)
    return NSSize(width: width, height: Theme.composeAttachmentImageHeight)
  }
}

// MARK: - Helpers

// MARK: - Send as Original

/// The Send as Original item in an attachment's menu. Unchecked on a photo or video, which goes
/// compressed without location or camera details; checked on an image or video file, which goes
/// untouched. Choosing it asks the owner to switch the item to its other form.
@MainActor
final class SendAsOriginalOption: NSObject, NSMenuItemValidation {
  /// Only ready photos and videos offer it; a tile still being prepared doesn't.
  var isOffered = false {
    didSet {
      menuItem.isHidden = !isOffered
      separator.isHidden = !isOffered
    }
  }

  var isOn = false {
    didSet { menuItem.state = isOn ? .on : .off }
  }

  var onChange: (() -> Void)?

  /// No untouched file was kept (a paste) or the system cleared it, so there's nothing to switch to.
  private var isMissingOriginal = false

  let menuItem = NSMenuItem(title: String(localized: "Send as Original"), action: #selector(toggle), keyEquivalent: "")
  let separator = NSMenuItem.separator()

  override init() {
    super.init()
    menuItem.target = self
    menuItem.image = NSImage(systemSymbolName: "doc", accessibilityDescription: nil)
    menuItem.isHidden = true
    separator.isHidden = true
  }

  /// Puts the item first in `menu`. A row configured again builds a new menu, and an item can
  /// only be in one, so it leaves the old one first.
  func install(in menu: NSMenu) {
    separator.menu?.removeItem(separator)
    menuItem.menu?.removeItem(menuItem)
    menu.insertItem(separator, at: 0)
    menu.insertItem(menuItem, at: 0)
  }

  /// The original's size and whether it carries a location, or nil when it is gone.
  func setSummary(_ summary: OriginalMediaSummary?) {
    isMissingOriginal = summary == nil
    menuItem.subtitle = summary?.detailText ?? String(localized: "No original file kept")
  }

  @objc private func toggle() {
    onChange?()
  }

  func validateMenuItem(_ menuItem: NSMenuItem) -> Bool {
    menuItem !== self.menuItem || !isMissingOriginal
  }
}

private struct MediaMeta {
  enum Kind {
    case image
    case video
  }

  let kind: Kind
  let aspectRatio: CGFloat
}

private enum DocumentAttachmentModel {
  case pending(PendingDocumentPresentation)
  case ready(DocumentInfo)

  var preferredHeight: CGFloat {
    switch self {
    case let .pending(presentation):
      presentation.preferredHeight
    case let .ready(documentInfo):
      DocumentPresentationPlan.preferredHeight(for: documentInfo)
    }
  }
}

private struct PendingDocumentPresentation {
  let fileName: String
  let fileSize: Int?
  let reservesThumbnailSpace: Bool

  var preferredHeight: CGFloat {
    reservesThumbnailSpace ? DocumentPresentationPlan.thumbnailSize : Theme.documentViewHeight
  }

  var mediaSize: CGFloat {
    reservesThumbnailSpace ? DocumentPresentationPlan.thumbnailSize : DocumentPresentationPlan.iconSize
  }
}

private final class AttachmentCollectionItem: NSCollectionViewItem {
  static let identifier = NSUserInterfaceItemIdentifier("AttachmentCollectionItem")

  override func loadView() {
    view = NSView()
  }

  override func prepareForReuse() {
    super.prepareForReuse()
    configureEmpty()
    view.alphaValue = 1
  }

  func configure(with child: NSView) {
    configureEmpty()

    child.translatesAutoresizingMaskIntoConstraints = false
    view.addSubview(child)

    NSLayoutConstraint.activate([
      child.leadingAnchor.constraint(equalTo: view.leadingAnchor),
      child.trailingAnchor.constraint(equalTo: view.trailingAnchor),
      child.topAnchor.constraint(equalTo: view.topAnchor),
      child.bottomAnchor.constraint(equalTo: view.bottomAnchor),
    ])
  }

  func configureEmpty() {
    view.layer?.removeAnimation(forKey: "composeAttachmentInsertion")
    view.alphaValue = 1
    view.subviews.forEach { $0.removeFromSuperview() }
  }
}

private final class DocumentAttachmentCollectionItem: NSCollectionViewItem {
  static let identifier = NSUserInterfaceItemIdentifier("DocumentAttachmentCollectionItem")

  override func loadView() {
    view = AttachmentHostView()
  }

  override func prepareForReuse() {
    super.prepareForReuse()
    view.layer?.removeAnimation(forKey: "composeAttachmentInsertion")
    view.alphaValue = 1
    (view as? AttachmentHostView)?.host(nil)
  }

  func configure(
    with model: DocumentAttachmentModel,
    originalOption: SendAsOriginalOption?,
    onRemove: @escaping () -> Void
  ) {
    let child: NSView = switch model {
    case let .pending(presentation):
      PendingDocumentAttachmentView(presentation: presentation, onRemove: onRemove)
    case let .ready(documentInfo):
      DocumentView(documentInfo: documentInfo, removeAction: onRemove)
    }
    (view as? AttachmentHostView)?.host(child)
    view.menu = originalOption.map { option in
      // An image or video file: Send as Original, checked, switches it back to a photo or video.
      let menu = NSMenu()
      let removeItem = NSMenuItem(title: String(localized: "Remove"), action: #selector(RemoveTarget.remove), keyEquivalent: "")
      let target = RemoveTarget(onRemove)
      removeItem.target = target
      removeItem.representedObject = target
      removeItem.image = NSImage(systemSymbolName: "trash", accessibilityDescription: nil)
      menu.addItem(removeItem)
      option.install(in: menu)
      return menu
    }
  }

  /// Keeps the Remove action alive for as long as its menu item.
  private final class RemoveTarget: NSObject {
    let action: () -> Void
    init(_ action: @escaping () -> Void) { self.action = action }
    @objc func remove() { action() }
  }
}

private final class AttachmentHostView: NSView {
  private weak var hostedView: NSView?

  func host(_ child: NSView?) {
    hostedView?.removeFromSuperview()
    hostedView = child
    guard let child else { return }
    addSubview(child)
    needsLayout = true
  }

  override func layout() {
    super.layout()
    hostedView?.frame = bounds
  }
}

private final class PendingDocumentAttachmentView: NSView {
  private let presentation: PendingDocumentPresentation
  private let onRemove: () -> Void
  private let progressIndicator = NSProgressIndicator()
  private let progressContainer = NSView()
  private let fileNameLabel = NSTextField(labelWithString: "")
  private let statusLabel = NSTextField(labelWithString: "")
  private let closeButton = NSButton()

  init(presentation: PendingDocumentPresentation, onRemove: @escaping () -> Void) {
    self.presentation = presentation
    self.onRemove = onRemove
    super.init(frame: NSRect(x: 0, y: 0, width: 300, height: presentation.preferredHeight))
    setupView()
  }

  @available(*, unavailable)
  required init?(coder: NSCoder) {
    fatalError("init(coder:) has not been implemented")
  }

  private func setupView() {
    progressContainer.wantsLayer = true
    progressContainer.layer?.cornerRadius = presentation.reservesThumbnailSpace
      ? DocumentPresentationPlan.thumbnailCornerRadius
      : DocumentPresentationPlan.iconSize / 2
    progressContainer.layer?.cornerCurve = .continuous
    progressContainer.layer?.backgroundColor = NSColor.black.withAlphaComponent(0.05).cgColor

    progressIndicator.style = .spinning
    progressIndicator.controlSize = .small
    progressIndicator.startAnimation(nil)

    fileNameLabel.stringValue = presentation.fileName
    fileNameLabel.font = .systemFont(ofSize: 12)
    fileNameLabel.lineBreakMode = .byTruncatingMiddle
    fileNameLabel.cell?.truncatesLastVisibleLine = true

    let size = presentation.fileSize.map { FileHelpers.formatFileSize(UInt64(max(0, $0))) }
    statusLabel.stringValue = ["Preparing", size].compactMap { $0 }.joined(separator: "  ·  ")
    statusLabel.font = .systemFont(ofSize: 12)
    statusLabel.textColor = .secondaryLabelColor

    closeButton.bezelStyle = .circular
    closeButton.isBordered = false
    closeButton.image = NSImage(systemSymbolName: "xmark", accessibilityDescription: "Remove")
    closeButton.target = self
    closeButton.action = #selector(remove)

    progressContainer.addSubview(progressIndicator)
    addSubview(progressContainer)
    addSubview(fileNameLabel)
    addSubview(statusLabel)
    addSubview(closeButton)
  }

  override func layout() {
    super.layout()
    let spinnerSize: CGFloat = 16
    let closeSize = DocumentPresentationPlan.closeButtonSize
    let mediaSize = presentation.mediaSize
    let mediaFrame = NSRect(
      x: 0,
      y: floor((bounds.height - mediaSize) / 2),
      width: mediaSize,
      height: mediaSize
    )
    let textX = mediaFrame.maxX + DocumentPresentationPlan.mediaSpacing
    let textWidth = max(0, bounds.width - textX - 32)
    let centerY = floor(bounds.midY)

    progressContainer.frame = mediaFrame
    progressIndicator.frame = NSRect(
      x: floor((mediaSize - spinnerSize) / 2),
      y: floor((mediaSize - spinnerSize) / 2),
      width: spinnerSize,
      height: spinnerSize
    )
    fileNameLabel.frame = NSRect(x: textX, y: centerY + 1, width: textWidth, height: 16)
    statusLabel.frame = NSRect(x: textX, y: centerY - 17, width: textWidth, height: 16)
    closeButton.frame = NSRect(
      x: max(0, bounds.width - closeSize),
      y: floor(centerY - closeSize / 2),
      width: closeSize,
      height: closeSize
    )
  }

  @objc private func remove() {
    onRemove()
  }
}
