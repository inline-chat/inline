import AVFoundation
import Combine
import GRDB
import InlineKit
import InlineUI
import Logger
import UIKit

private final class InlineAnimatedVideoPlayerView: UIView {
  private var player: AVPlayer?
  private var endObserver: NSObjectProtocol?
  private var currentURL: URL?

  override static var layerClass: AnyClass {
    AVPlayerLayer.self
  }

  private var playerLayer: AVPlayerLayer {
    guard let playerLayer = layer as? AVPlayerLayer else {
      fatalError("InlineAnimatedVideoPlayerView must be backed by AVPlayerLayer")
    }
    return playerLayer
  }

  override init(frame: CGRect) {
    super.init(frame: frame)
    translatesAutoresizingMaskIntoConstraints = false
    isUserInteractionEnabled = false
    isHidden = true
    playerLayer.videoGravity = .resizeAspectFill
  }

  @available(*, unavailable)
  required init?(coder: NSCoder) {
    fatalError("init(coder:) has not been implemented")
  }

  func play(url: URL) {
    if currentURL == url, let player {
      if let duration = player.currentItem?.duration,
         duration.seconds.isFinite,
         player.currentTime() >= duration {
        player.seek(to: .zero, toleranceBefore: .zero, toleranceAfter: .zero)
      }
      player.play()
      return
    }

    stop()
    currentURL = url

    let item = AVPlayerItem(url: url)
    let player = AVPlayer(playerItem: item)
    player.isMuted = true
    player.actionAtItemEnd = .pause
    player.preventsDisplaySleepDuringVideoPlayback = false

    endObserver = NotificationCenter.default.addObserver(
      forName: .AVPlayerItemDidPlayToEndTime,
      object: item,
      queue: .main
    ) { [weak self] _ in
      self?.replayFromStart()
    }

    playerLayer.player = player
    self.player = player
    player.play()
  }

  func stop() {
    if let endObserver {
      NotificationCenter.default.removeObserver(endObserver)
      self.endObserver = nil
    }
    player?.pause()
    playerLayer.player = nil
    player = nil
    currentURL = nil
  }

  private func replayFromStart() {
    guard window != nil, !isHidden else { return }
    player?.seek(to: .zero, toleranceBefore: .zero, toleranceAfter: .zero) { [weak self] _ in
      guard let self, self.window != nil, !self.isHidden else { return }
      self.player?.play()
    }
  }

  override func didMoveToWindow() {
    super.didMoveToWindow()
    if window == nil {
      player?.pause()
    } else {
      player?.play()
    }
  }

  deinit {
    stop()
  }
}

final class NewVideoView: UIView {
  // MARK: - Properties

  private static let overlaySymbolConfiguration = UIImage.SymbolConfiguration(pointSize: 22, weight: .semibold)

  private static func overlaySymbolImage(named systemName: String) -> UIImage? {
    UIImage(systemName: systemName, withConfiguration: overlaySymbolConfiguration)?
      .withTintColor(.white, renderingMode: .alwaysOriginal)
  }

  private enum ActiveTransfer {
    case downloading(videoId: Int64)
    case uploading(videoLocalId: Int64, transactionId: String?, randomId: Int64?)
  }

  private(set) var fullMessage: FullMessage
  private let maxWidth = NewPhotoView.maximumWidth
  private let maxHeight = NewPhotoView.maximumHeight
  private let minWidth = NewPhotoView.minimumWidth
  private let cornerRadius: CGFloat = 16.0
  private let maskLayer = CAShapeLayer()
  private var imageConstraints: [NSLayoutConstraint] = []
  /// The size the next message view planned for this video. Its planner shrinks media to fit
  /// narrow rows, so the view takes this size instead of its own when set.
  var plannedSize: CGSize? {
    didSet {
      if plannedSize != oldValue { setupVideoConstraints() }
    }
  }

  /// Set when this video reaches the bubble's bottom edge: the picture continues past the view's
  /// bounds into the tail, and the badge and play button stay on the bubble's body.
  var bubbleBleed: MessageBubbleTailGeometry.MediaBleed? {
    didSet {
      guard bubbleBleed != oldValue else { return }
      for constraint in bleedLeadingConstraints {
        constraint.constant = -(bubbleBleed?.leadingBleed ?? 0)
      }
      for constraint in bleedTrailingConstraints {
        constraint.constant = bubbleBleed?.trailingBleed ?? 0
      }
      setupVideoConstraints()
      updateMask()
    }
  }

  private var bleedLeadingConstraints: [NSLayoutConstraint] = []
  private var bleedTrailingConstraints: [NSLayoutConstraint] = []

  /// A tile of an album grid: square corners; the grid's host rounds the album's outer corners.
  var isAlbumTile = false {
    didSet {
      guard isAlbumTile != oldValue else { return }
      updateMask()
    }
  }

  /// False when the host rounds this view (the next message view clips media to the bubble's
  /// corners, inside its frame); the older view lets the media round itself.
  var masksOwnCorners = true {
    didSet { if masksOwnCorners != oldValue { updateMask() } }
  }

  /// A tile that rounds its own corners (album styles whose tiles stand apart: stacks, cards).
  var albumTileCornerRadius: CGFloat = 0 {
    didSet { if albumTileCornerRadius != oldValue { updateMask() } }
  }

  private var downloadProgressCancellable: AnyCancellable?
  private var uploadProgressCancellable: AnyCancellable?
  private var uploadProgressBindingTask: Task<Void, Never>?
  private var uploadProgressLocalId: Int64?
  private var uploadProgressSnapshot: UploadProgressSnapshot?
  private var downloadProgressSnapshot: DownloadProgress?
  private var activeTransfer: ActiveTransfer?
  private var isDownloading = false
  private var isPresentingViewer = false
  private var pendingViewerURL: URL?
  private var downloadProgress: Double = 0
  private var resolvedVideoLocalPath: String?

  private var hasText: Bool {
    fullMessage.message.text?.isEmpty == false
  }

  private var hasReply: Bool {
    fullMessage.message.repliedToMessageId != nil
  }

  private struct ImageDimensions {
    let width: CGFloat
    let height: CGFloat
  }

  private let thumbnailView: PlatformPhotoView = {
    let view = PlatformPhotoView()
    view.translatesAutoresizingMaskIntoConstraints = false
    view.photoContentMode = .aspectFill
    return view
  }()

  private let animatedPlayerView = InlineAnimatedVideoPlayerView()

  private let tinyThumbnailBackgroundView: InlineTinyThumbnailBackgroundView = {
    let view = InlineTinyThumbnailBackgroundView()
    view.translatesAutoresizingMaskIntoConstraints = false
    return view
  }()

  private let highlightOverlay: UIView = {
    let view = UIView()
    view.translatesAutoresizingMaskIntoConstraints = false
    view.backgroundColor = UIColor.white.withAlphaComponent(0.1)
    view.alpha = 0
    view.isUserInteractionEnabled = false
    return view
  }()

  private let overlayBackground: UIView = {
    let view = UIView()
    view.translatesAutoresizingMaskIntoConstraints = false
    view.backgroundColor = UIColor.black.withAlphaComponent(0.35)
    view.layer.masksToBounds = true
    return view
  }()

  private let overlayIconView: UIImageView = {
    let imageView = UIImageView(image: NewVideoView.overlaySymbolImage(named: "play.fill"))
    imageView.translatesAutoresizingMaskIntoConstraints = false
    imageView.tintColor = .white
    imageView.contentMode = .scaleAspectFit
    return imageView
  }()

  private let transferProgressView: CircularProgressHostingView = {
    let view = CircularProgressHostingView()
    view.translatesAutoresizingMaskIntoConstraints = false
    view.isHidden = true
    return view
  }()

  private let cancelTransferButton: UIButton = {
    let config = UIImage.SymbolConfiguration(pointSize: 14, weight: .bold)
    let button = UIButton(type: .system)
    button.translatesAutoresizingMaskIntoConstraints = false
    button.setImage(UIImage(systemName: "xmark", withConfiguration: config), for: .normal)
    button.tintColor = .white
    button.isHidden = true
    button.accessibilityLabel = String(localized: "Cancel transfer")
    return button
  }()

  private let durationBadge: PillLabel = {
    let label = PillLabel()
    label.font = .systemFont(ofSize: 10, weight: .semibold)
    label.textColor = .white
    label.backgroundColor = UIColor.black.withAlphaComponent(0.55)
    label.layer.masksToBounds = true
    label.textAlignment = .center
    label.translatesAutoresizingMaskIntoConstraints = false
    label.isHidden = true
    return label
  }()

  private final class PillLabel: UILabel {
    private let textInsets = UIEdgeInsets(top: 2, left: 6, bottom: 2, right: 6)

    override func drawText(in rect: CGRect) {
      super.drawText(in: rect.inset(by: textInsets))
    }

    override var intrinsicContentSize: CGSize {
      let size = super.intrinsicContentSize
      return CGSize(
        width: size.width + textInsets.left + textInsets.right,
        height: size.height + textInsets.top + textInsets.bottom
      )
    }

    override func layoutSubviews() {
      super.layoutSubviews()
      layer.cornerRadius = bounds.height / 2
    }
  }

  // MARK: - Initialization

  init(_ fullMessage: FullMessage) {
    self.fullMessage = fullMessage
    resolvedVideoLocalPath = fullMessage.videoInfo?.video.localPath
    super.init(frame: .zero)

    setupViews()
  }

  @available(*, unavailable)
  required init?(coder: NSCoder) {
    fatalError("init(coder:) has not been implemented")
  }

  deinit {
    animatedPlayerView.stop()
    clearDownloadProgressBinding(resetState: true)
    clearUploadProgressBinding(resetState: true)
  }

  override func didMoveToSuperview() {
    super.didMoveToSuperview()

    if superview == nil {
      animatedPlayerView.stop()
      animatedPlayerView.isHidden = true
      clearDownloadProgressBinding(resetState: false, resetActivity: false)
      clearUploadProgressBinding(resetState: false)
    } else {
      syncUploadProgressBinding()
      if isDownloadInFlight(), let videoId = fullMessage.videoInfo?.id {
        bindProgressIfNeeded(videoId: videoId)
      }
      requestAutoDownloadIfNeeded()
      updateDurationLabel()
      updateOverlay()
      updateAnimatedPlayback()
    }
  }

  override func didMoveToWindow() {
    super.didMoveToWindow()
    updateAnimatedPlayback()
  }

  private func requestAutoDownloadIfNeeded() {
    guard let videoInfo = fullMessage.videoInfo else { return }
    guard videoInfo.video.cdnUrl?.isEmpty == false else { return }
    guard videoLocalUrl().flatMap({ FileManager.default.fileExists(atPath: $0.path) }) != true else { return }
    guard !FileDownloader.shared.isVideoDownloadActive(videoId: videoInfo.id) else { return }

    let sizeBytes = videoInfo.video.size.map(Int64.init)
    guard AutoDownloadPolicy.shouldDownload(kind: .media, sizeBytes: sizeBytes) else { return }

    startDownloadIfNeeded(priority: .visible)
  }

  // MARK: - Setup

  private func calculateImageDimensions(width: Int, height: Int) -> ImageDimensions {
    let size = Self.displaySize(width: width, height: height)
    return ImageDimensions(width: size.width, height: size.height)
  }

  /// The size this view gives a `width`×`height` video in a bubble; the next message view plans
  /// with it. Videos without a known size use the minimum width square.
  static func displaySize(width: Int?, height: Int?) -> CGSize {
    let maxWidth = NewPhotoView.maximumWidth
    let maxHeight = NewPhotoView.maximumHeight
    let minWidth = NewPhotoView.minimumWidth
    guard let width, let height, width > 0, height > 0 else {
      return CGSize(width: minWidth, height: minWidth)
    }
    let aspectRatio = CGFloat(width) / CGFloat(height)

    var calculatedWidth: CGFloat
    var calculatedHeight: CGFloat

    if width > height {
      calculatedWidth = min(maxWidth, CGFloat(width))
      calculatedHeight = calculatedWidth / aspectRatio
    } else {
      calculatedHeight = min(maxHeight, CGFloat(height))
      calculatedWidth = calculatedHeight * aspectRatio
    }

    if calculatedHeight > maxHeight {
      calculatedHeight = maxHeight
      calculatedWidth = calculatedHeight * aspectRatio
    }

    if calculatedWidth > maxWidth {
      calculatedWidth = maxWidth
      calculatedHeight = calculatedWidth / aspectRatio
    }

    if calculatedWidth < minWidth {
      calculatedWidth = minWidth
      calculatedHeight = calculatedWidth / aspectRatio
    }

    return CGSize(width: calculatedWidth, height: calculatedHeight)
  }

  private func setupVideoConstraints() {
    if !imageConstraints.isEmpty {
      NSLayoutConstraint.deactivate(imageConstraints)
      imageConstraints.removeAll()
    }

    guard let width = fullMessage.videoInfo?.video.width,
          let height = fullMessage.videoInfo?.video.height,
          width > 0,
          height > 0
    else {
      let size = minWidth
      imageConstraints = [
        widthAnchor.constraint(equalToConstant: plannedSize?.width ?? size),
        heightAnchor.constraint(equalToConstant: plannedSize?.height ?? size),

        thumbnailView.topAnchor.constraint(equalTo: topAnchor),
        thumbnailView.leadingAnchor.constraint(equalTo: leadingAnchor, constant: -(bubbleBleed?.leadingBleed ?? 0)),
        thumbnailView.trailingAnchor.constraint(equalTo: trailingAnchor, constant: bubbleBleed?.trailingBleed ?? 0),
        thumbnailView.bottomAnchor.constraint(equalTo: bottomAnchor),
      ]
      NSLayoutConstraint.activate(imageConstraints)
      return
    }

    let dimensions = plannedSize.map { ImageDimensions(width: $0.width, height: $0.height) }
      ?? calculateImageDimensions(width: width, height: height)
    let widthConstraint = widthAnchor.constraint(equalToConstant: dimensions.width)
    let heightConstraint = heightAnchor.constraint(equalToConstant: dimensions.height)

    imageConstraints = [
      widthConstraint,
      heightConstraint,
      thumbnailView.topAnchor.constraint(equalTo: topAnchor),
      thumbnailView.leadingAnchor.constraint(equalTo: leadingAnchor, constant: -(bubbleBleed?.leadingBleed ?? 0)),
      thumbnailView.trailingAnchor.constraint(equalTo: trailingAnchor, constant: bubbleBleed?.trailingBleed ?? 0),
      thumbnailView.bottomAnchor.constraint(equalTo: bottomAnchor),
    ]

    NSLayoutConstraint.activate(imageConstraints)
  }

  private func setupViews() {
    backgroundColor = UIColor.black.withAlphaComponent(0.1)
    addSubview(tinyThumbnailBackgroundView)
    addSubview(thumbnailView)
    addSubview(animatedPlayerView)
    addSubview(highlightOverlay)
    addSubview(overlayBackground)
    overlayBackground.addSubview(overlayIconView)
    overlayBackground.addSubview(transferProgressView)
    overlayBackground.addSubview(cancelTransferButton)
    addSubview(durationBadge)

    bleedLeadingConstraints = [
      tinyThumbnailBackgroundView.leadingAnchor.constraint(equalTo: leadingAnchor),
      animatedPlayerView.leadingAnchor.constraint(equalTo: leadingAnchor),
      highlightOverlay.leadingAnchor.constraint(equalTo: leadingAnchor),
    ]
    bleedTrailingConstraints = [
      tinyThumbnailBackgroundView.trailingAnchor.constraint(equalTo: trailingAnchor),
      animatedPlayerView.trailingAnchor.constraint(equalTo: trailingAnchor),
      highlightOverlay.trailingAnchor.constraint(equalTo: trailingAnchor),
    ]
    NSLayoutConstraint.activate(bleedLeadingConstraints + bleedTrailingConstraints + [
      tinyThumbnailBackgroundView.topAnchor.constraint(equalTo: topAnchor),
      tinyThumbnailBackgroundView.bottomAnchor.constraint(equalTo: bottomAnchor),

      animatedPlayerView.topAnchor.constraint(equalTo: topAnchor),
      animatedPlayerView.bottomAnchor.constraint(equalTo: bottomAnchor),

      overlayBackground.centerXAnchor.constraint(equalTo: centerXAnchor),
      overlayBackground.centerYAnchor.constraint(equalTo: centerYAnchor),
      overlayBackground.widthAnchor.constraint(equalToConstant: 44),
      overlayBackground.heightAnchor.constraint(equalToConstant: 44),

      overlayIconView.centerXAnchor.constraint(equalTo: overlayBackground.centerXAnchor),
      overlayIconView.centerYAnchor.constraint(equalTo: overlayBackground.centerYAnchor),

      transferProgressView.topAnchor.constraint(equalTo: overlayBackground.topAnchor, constant: 3),
      transferProgressView.leadingAnchor.constraint(equalTo: overlayBackground.leadingAnchor, constant: 3),
      transferProgressView.trailingAnchor.constraint(equalTo: overlayBackground.trailingAnchor, constant: -3),
      transferProgressView.bottomAnchor.constraint(equalTo: overlayBackground.bottomAnchor, constant: -3),

      // The whole progress circle cancels; a glyph-sized button let taps on the ring open the video.
      cancelTransferButton.topAnchor.constraint(equalTo: overlayBackground.topAnchor),
      cancelTransferButton.leadingAnchor.constraint(equalTo: overlayBackground.leadingAnchor),
      cancelTransferButton.trailingAnchor.constraint(equalTo: overlayBackground.trailingAnchor),
      cancelTransferButton.bottomAnchor.constraint(equalTo: overlayBackground.bottomAnchor),

      durationBadge.leadingAnchor.constraint(equalTo: leadingAnchor, constant: 8),
      durationBadge.topAnchor.constraint(equalTo: topAnchor, constant: 6),

      highlightOverlay.topAnchor.constraint(equalTo: topAnchor),
      highlightOverlay.bottomAnchor.constraint(equalTo: bottomAnchor),
    ])

    durationBadge.setContentCompressionResistancePriority(.required, for: .horizontal)
    durationBadge.setContentHuggingPriority(.required, for: .horizontal)

    setupVideoConstraints()
    setupMask()
    setupGestures()
    updateTinyThumbnailBackground()
    updateImage()
    syncUploadProgressBinding()
    updateDurationLabel()
    updateOverlay()
    updateAnimatedPlayback()
  }

  private func setupGestures() {
    let tapGesture = UITapGestureRecognizer(target: self, action: #selector(handleTap))
    tapGesture.delegate = self
    addGestureRecognizer(tapGesture)
    cancelTransferButton.addTarget(self, action: #selector(handleCancelTransfer), for: .touchUpInside)
  }

  private func setupMask() {
    maskLayer.fillColor = UIColor.black.cgColor
    layer.mask = maskLayer
  }

  private func updateMask() {
    if let bubbleBleed, !isAlbumTile {
      maskLayer.path = bubbleBleed.maskPath(in: bounds)
      return
    }
    if isAlbumTile || !masksOwnCorners {
      maskLayer.path = albumTileCornerRadius > 0
        ? UIBezierPath(roundedRect: bounds, cornerRadius: albumTileCornerRadius).cgPath
        : UIBezierPath(rect: bounds).cgPath
      return
    }

    // Edges meeting a header above, or a caption or reactions below, stay square.
    var roundingCorners: UIRectCorner = []
    if !hasReply { roundingCorners.formUnion([.topLeft, .topRight]) }
    if !hasText, fullMessage.reactions.isEmpty { roundingCorners.formUnion([.bottomLeft, .bottomRight]) }

    let viewBounds = CGRect(x: 0, y: 0, width: bounds.width, height: bounds.height)
    let bezierPath = UIBezierPath(
      roundedRect: viewBounds,
      byRoundingCorners: roundingCorners,
      cornerRadii: CGSize(width: cornerRadius, height: cornerRadius)
    )

    maskLayer.path = bezierPath.cgPath
  }

  override func layoutSubviews() {
    super.layoutSubviews()
    updateMask()
    overlayBackground.layer.cornerRadius = overlayBackground.bounds.height / 2
  }

  // MARK: - Public

  public func update(with fullMessage: FullMessage) {
    let prev = self.fullMessage
    self.fullMessage = fullMessage
    if prev.videoInfo?.id != fullMessage.videoInfo?.id {
      resolvedVideoLocalPath = fullMessage.videoInfo?.video.localPath
    } else if let localPath = fullMessage.videoInfo?.video.localPath {
      resolvedVideoLocalPath = localPath
    }
    updateMask()
    updateTinyThumbnailBackground()
    syncUploadProgressBinding()

    if prev.videoInfo?.id == fullMessage.videoInfo?.id,
       prev.videoInfo?.thumbnail?.bestPhotoSize()?.localPath
       == fullMessage.videoInfo?.thumbnail?.bestPhotoSize()?.localPath {
      updateOverlay()
      updateDurationLabel()
      updateAnimatedPlayback()
      return
    }

    clearDownloadProgressBinding(resetState: true)
    activeTransfer = nil

    setupVideoConstraints()
    updateImage()
    updateDurationLabel()
    updateOverlay()
    updateAnimatedPlayback()
  }

  // MARK: - Thumbnail Loading

  private func updateImage() {
    thumbnailView.setPhoto(fullMessage.videoInfo?.thumbnail, reloadMessageOnFinish: fullMessage.message)
  }

  private func updateTinyThumbnailBackground() {
    tinyThumbnailBackgroundView.setPhoto(fullMessage.videoInfo?.thumbnail)
  }

  private var shouldPlayAnimatedInline: Bool {
    fullMessage.videoInfo?.video.isAnimated == true
  }

  private func updateAnimatedPlayback() {
    guard shouldPlayAnimatedInline,
          superview != nil,
          window != nil,
          let local = videoLocalUrl(),
          FileManager.default.fileExists(atPath: local.path)
    else {
      animatedPlayerView.stop()
      animatedPlayerView.isHidden = true
      return
    }

    animatedPlayerView.isHidden = false
    animatedPlayerView.play(url: local)
  }

  // MARK: - Overlay

  private func updateOverlay() {
    let isVideoDownloaded = hasLocalVideoFile()
    if isVideoDownloaded {
      clearDownloadProgressBinding(resetState: true)
      isDownloading = false
    }

    let isUploading = isPendingUpload()
      || uploadProgressSnapshot?.stage == .processing
      || uploadProgressSnapshot?.stage == .uploading
    let globalDownloadActive = fullMessage.videoInfo
      .map { FileDownloader.shared.isVideoDownloadActive(videoId: $0.id) } ?? false
    let downloading = !isVideoDownloaded && (isDownloading || globalDownloadActive)
    let shouldHideAnimatedOverlay = shouldPlayAnimatedInline && isVideoDownloaded && !isUploading && !downloading

    if isUploading {
      let uploadProgress = max(0, min(uploadProgressSnapshot?.fractionCompleted ?? 0, 1))
      overlayIconView.isHidden = true
      transferProgressView.isHidden = false
      cancelTransferButton.isHidden = false
      transferProgressView.setProgress(uploadProgress)
      if let videoLocalId = fullMessage.videoInfo?.video.id {
        activeTransfer = .uploading(
          videoLocalId: videoLocalId,
          transactionId: fullMessage.message.transactionId,
          randomId: fullMessage.message.randomId
        )
      } else {
        activeTransfer = nil
      }
    } else if downloading {
      let progress = currentDownloadProgressSnapshot()
      downloadProgressSnapshot = progress
      downloadProgress = progress?.progress ?? 0
      overlayIconView.isHidden = true
      transferProgressView.isHidden = false
      cancelTransferButton.isHidden = false
      transferProgressView.setProgress(downloadProgress)
      if let videoId = fullMessage.videoInfo?.id {
        activeTransfer = .downloading(videoId: videoId)
      } else {
        activeTransfer = nil
      }
      if let videoId = fullMessage.videoInfo?.id {
        bindProgressIfNeeded(videoId: videoId)
      }
    } else {
      overlayIconView.image = Self.overlaySymbolImage(named: isVideoDownloaded ? "play.fill" : "arrow.down")
      overlayIconView.isHidden = false
      transferProgressView.isHidden = true
      cancelTransferButton.isHidden = true
      activeTransfer = nil
    }

    overlayBackground.isHidden = shouldHideAnimatedOverlay
    updateAnimatedPlayback()
  }

  private func updateDurationLabel() {
    if !Thread.isMainThread {
      DispatchQueue.main.async { [weak self] in
        self?.updateDurationLabel()
      }
      return
    }

    if isPendingUpload() {
      durationBadge.isHidden = false
      if let uploadProgressSnapshot {
        switch uploadProgressSnapshot.stage {
        case .processing:
          durationBadge.text = String(localized: "Processing")
        case .uploading, .completed:
          durationBadge.text = uploadProgressLabel(uploadProgressSnapshot)
        case .failed:
          durationBadge.text = uploadProgressSnapshot.pendingRetryDescription
        }
      } else {
        durationBadge.text = String(localized: "Processing")
      }
      return
    }

    if isDownloadInFlight(), let downloadProgressSnapshot = currentDownloadProgressSnapshot() {
      durationBadge.isHidden = false
      durationBadge.text = downloadProgressLabel(downloadProgressSnapshot)
      return
    }

    if shouldPlayAnimatedInline {
      durationBadge.isHidden = true
      return
    }

    guard let duration = fullMessage.videoInfo?.video.duration, duration > 0 else {
      durationBadge.isHidden = true
      return
    }

    durationBadge.isHidden = false
    durationBadge.text = formatDuration(seconds: duration)
  }

  private func formatDuration(seconds: Int) -> String {
    let mins = seconds / 60
    let secs = seconds % 60
    if mins >= 60 {
      let hours = mins / 60
      let remMins = mins % 60
      return String(format: "%d:%02d:%02d", hours, remMins, secs)
    }
    return String(format: "%d:%02d", mins, secs)
  }

  private func uploadProgressLabel(_ progress: UploadProgressSnapshot) -> String {
    if progress.totalBytes > 0 {
      return "\(formatTransferBytes(progress.bytesSent))/\(formatTransferBytes(progress.totalBytes))"
    }

    if progress.fractionCompleted > 0 {
      let percent = Int((progress.fractionCompleted * 100).rounded())
      return "\(percent)%"
    }

    return String(localized: "Uploading")
  }

  private func downloadProgressLabel(_ progress: DownloadProgress) -> String {
    let totalBytes = progress.totalBytes > 0 ? progress.totalBytes : Int64(fullMessage.videoInfo?.video.size ?? 0)
    if totalBytes > 0 {
      return "\(formatTransferBytes(progress.bytesReceived))/\(formatTransferBytes(totalBytes))"
    }

    if progress.progress > 0 {
      let percent = Int((progress.progress * 100).rounded())
      return "\(percent)%"
    }

    return String(localized: "Downloading")
  }

  private func formatTransferBytes(_ bytes: Int64) -> String {
    ByteCountFormatter.string(fromByteCount: max(0, bytes), countStyle: .file)
  }

  private func isPendingUpload() -> Bool {
    fullMessage.message.status == .sending && fullMessage.videoInfo?.video.cdnUrl == nil
  }

  private func isDownloadInFlight() -> Bool {
    guard !hasLocalVideoFile() else { return false }
    let globalDownloadActive = fullMessage.videoInfo
      .map { FileDownloader.shared.isVideoDownloadActive(videoId: $0.id) } ?? false
    return isDownloading || globalDownloadActive
  }

  private func currentDownloadProgressSnapshot() -> DownloadProgress? {
    guard let videoId = fullMessage.videoInfo?.id else { return nil }
    let progressId = "video_\(videoId)"

    if let downloadProgressSnapshot, downloadProgressSnapshot.id == progressId {
      return downloadProgressSnapshot
    }

    if let progress = FileDownloader.shared.currentVideoProgress(videoId: videoId) {
      return progress
    }

    let totalBytes = Int64(fullMessage.videoInfo?.video.size ?? 0)
    return DownloadProgress(id: progressId, bytesReceived: 0, totalBytes: totalBytes)
  }

  // MARK: - Playback

  /// The thumbnail the media gallery opens from and closes into.
  var gallerySourceView: UIView {
    thumbnailView
  }

  @objc private func handleTap() {
    // In a chat, open the chat's media gallery, which streams the video while it plays.
    if let messagesView = enclosingMediaGalleryPresenter(),
       messagesView.presentMediaGallery(for: fullMessage, sourceImage: snapshotThumbnail())
    {
      return
    }

    if let local = videoLocalUrl(), FileManager.default.fileExists(atPath: local.path) {
      presentViewer(url: local)
      return
    }

    startDownloadIfNeeded()
  }

  private func presentViewer(url: URL) {
    guard let viewController = findViewController() else { return }
    guard !isPresentingViewer else { return }
    if viewController.presentedViewController != nil || viewController.isBeingPresented || viewController.isBeingDismissed {
      pendingViewerURL = url
      return
    }

    let controller = MediaGalleryViewController(
      videoURL: url,
      sourceView: thumbnailView,
      sourceImage: snapshotThumbnail()
    )
    controller.onDismiss = { [weak self] in
      guard let self else { return }
      self.isPresentingViewer = false
      if let pending = self.pendingViewerURL {
        self.pendingViewerURL = nil
        DispatchQueue.main.async { [weak self] in
          self?.presentViewer(url: pending)
        }
      }
    }

    isPresentingViewer = true
    viewController.present(controller, animated: false)
  }

  private func enclosingMediaGalleryPresenter() -> ChatMediaGalleryPresenting? {
    var view = superview
    while let current = view {
      if let messagesView = current as? ChatMediaGalleryPresenting {
        return messagesView
      }
      view = current.superview
    }
    return nil
  }

  /// A tap downloads at user priority; automatic downloads pass `.visible`.
  private func startDownloadIfNeeded(priority: NativeDownloadPriority = .userInitiated) {
    guard let videoInfo = fullMessage.videoInfo else { return }
    guard videoInfo.video.cdnUrl != nil else { return }

    if FileDownloader.shared.isVideoDownloadActive(videoId: videoInfo.id) {
      isDownloading = true
      downloadProgressSnapshot = currentDownloadProgressSnapshot()
      downloadProgress = downloadProgressSnapshot?.progress ?? 0
      transferProgressView.setProgress(downloadProgress)
      updateDurationLabel()
      updateOverlay()
      bindProgressIfNeeded(videoId: videoInfo.id)
      return
    }

    isDownloading = true
    downloadProgressSnapshot = currentDownloadProgressSnapshot()
    downloadProgress = downloadProgressSnapshot?.progress ?? 0
    transferProgressView.setProgress(downloadProgress)
    updateDurationLabel()
    updateOverlay()
    FileDownloader.shared.downloadVideo(video: videoInfo, for: fullMessage.message, priority: priority) { [weak self] result in
      DispatchQueue.main.async { [weak self] in
        guard let self else { return }
        switch result {
        case let .success(localURL):
          self.resolvedVideoLocalPath = localURL.lastPathComponent
        case .failure:
          self.clearDownloadProgressBinding(resetState: true)
          self.updateDurationLabel()
          self.updateOverlay()
          return
        }

        if let local = self.videoLocalUrl(), FileManager.default.fileExists(atPath: local.path) {
          self.clearDownloadProgressBinding(resetState: true)
          self.updateDurationLabel()
        }
        self.updateOverlay()
      }
    }

    bindProgressIfNeeded(videoId: videoInfo.id)
  }

  private func bindProgressIfNeeded(videoId: Int64) {
    guard downloadProgressCancellable == nil else { return }

    if downloadProgressSnapshot == nil {
      downloadProgressSnapshot = currentDownloadProgressSnapshot()
      updateDurationLabel()
    }

    downloadProgressCancellable = FileDownloader.shared.videoProgressPublisher(videoId: videoId)
      .receive(on: DispatchQueue.main)
      .sink { [weak self] progress in
        guard let self else { return }
        guard self.fullMessage.videoInfo?.id == videoId, progress.id == "video_\(videoId)" else { return }

        if let local = self.videoLocalUrl(), FileManager.default.fileExists(atPath: local.path) {
          self.clearDownloadProgressBinding(resetState: true)
          self.activeTransfer = nil
          self.updateDurationLabel()
          self.updateOverlay()
          return
        }

        if progress.error == nil {
          self.downloadProgressSnapshot = progress
          self.downloadProgress = progress.progress
          self.transferProgressView.setProgress(progress.progress)
          self.updateDurationLabel()
        }

        if progress.error != nil {
          self.clearDownloadProgressBinding(resetState: true)
          self.activeTransfer = nil
          self.updateDurationLabel()
          self.updateOverlay()
        }
      }
  }

  @objc private func handleCancelTransfer() {
    guard let activeTransfer else { return }

    switch activeTransfer {
    case let .downloading(videoId):
      FileDownloader.shared.cancelVideoDownload(videoId: videoId)
      guard !FileDownloader.shared.isVideoDownloadActive(videoId: videoId) else { return }
      clearDownloadProgressBinding(resetState: true)
      transferProgressView.setProgress(0)
      self.activeTransfer = nil
      updateDurationLabel()
      updateOverlay()

    case .uploading:
      guard PendingMessageCanceller.cancel(fullMessage) else { return }

      clearUploadProgressBinding(resetState: true)
      transferProgressView.setProgress(0)
      self.activeTransfer = nil
      updateOverlay()
    }
  }

  private func syncUploadProgressBinding() {
    guard isPendingUpload(), let videoLocalId = fullMessage.videoInfo?.video.id else {
      clearUploadProgressBinding(resetState: true)
      return
    }

    if uploadProgressLocalId == videoLocalId,
       uploadProgressCancellable != nil || uploadProgressBindingTask != nil {
      return
    }

    clearUploadProgressBinding(resetState: false)
    uploadProgressLocalId = videoLocalId
    let uploadId = "video_\(videoLocalId)"
    if uploadProgressSnapshot?.id != uploadId {
      uploadProgressSnapshot = .processing(id: uploadId)
    }

    uploadProgressBindingTask = Task { @MainActor [weak self] in
      guard let self else { return }
      if let current = await FileUploader.shared.currentVideoProgress(videoLocalId: videoLocalId) {
        guard !Task.isCancelled, self.uploadProgressLocalId == videoLocalId else { return }
        self.uploadProgressSnapshot = current
        self.updateDurationLabel()
        self.updateOverlay()
      }

      let publisher = await FileUploader.shared.videoProgressPublisher(videoLocalId: videoLocalId)
      guard !Task.isCancelled, self.uploadProgressLocalId == videoLocalId else { return }

      self.uploadProgressBindingTask = nil
      self.uploadProgressCancellable = publisher
        .receive(on: DispatchQueue.main)
        .sink { [weak self] progress in
          guard let self else { return }
          guard self.uploadProgressLocalId == videoLocalId else { return }
          self.uploadProgressSnapshot = progress
          self.updateDurationLabel()
          self.updateOverlay()
        }
    }
  }

  private func clearUploadProgressBinding(resetState: Bool) {
    uploadProgressBindingTask?.cancel()
    uploadProgressBindingTask = nil
    uploadProgressCancellable?.cancel()
    uploadProgressCancellable = nil
    uploadProgressLocalId = nil
    if resetState {
      uploadProgressSnapshot = nil
    }
  }

  private func clearDownloadProgressBinding(resetState: Bool, resetActivity: Bool = true) {
    downloadProgressCancellable?.cancel()
    downloadProgressCancellable = nil
    if resetActivity {
      isDownloading = false
    }
    if resetState {
      downloadProgressSnapshot = nil
      downloadProgress = 0
      transferProgressView.setProgress(0)
    }
  }

  private func videoLocalUrl() -> URL? {
    if let localPath = fullMessage.videoInfo?.video.localPath ?? resolvedVideoLocalPath {
      return FileCache.getUrl(for: .videos, localPath: localPath)
    }
    return nil
  }

  private func hasLocalVideoFile() -> Bool {
    guard let local = videoLocalUrl() else { return false }
    return FileManager.default.fileExists(atPath: local.path)
  }

  private func findViewController() -> UIViewController? {
    var responder: UIResponder? = self
    while let nextResponder = responder?.next {
      if let viewController = nextResponder as? UIViewController {
        return viewController
      }
      responder = nextResponder
    }
    return nil
  }

  // MARK: - Highlight

  func showHighlight() {
    highlightOverlay.layer.removeAllAnimations()
    highlightOverlay.alpha = 0
    UIView.animate(withDuration: 0.18, animations: { [weak self] in
      self?.highlightOverlay.alpha = 1
    }, completion: { [weak self] _ in
      guard let self else { return }
      UIView.animate(withDuration: 0.5, delay: 0.2, options: [], animations: {
        self.highlightOverlay.alpha = 0
      }, completion: nil)
    })
  }

  func clearHighlight() {
    highlightOverlay.layer.removeAllAnimations()
    highlightOverlay.alpha = 0
  }

  // MARK: - Snapshot

  private func snapshotThumbnail() -> UIImage? {
    guard thumbnailView.bounds.width > 0, thumbnailView.bounds.height > 0 else { return nil }
    let renderer = UIGraphicsImageRenderer(bounds: thumbnailView.bounds)
    return renderer.image { context in
      thumbnailView.layer.render(in: context.cgContext)
    }
  }
}

extension NewVideoView: UIGestureRecognizerDelegate {
  func gestureRecognizer(_ gestureRecognizer: UIGestureRecognizer, shouldReceive touch: UITouch) -> Bool {
    if let touchedView = touch.view, touchedView.isDescendant(of: cancelTransferButton) {
      return false
    }
    return true
  }
}
