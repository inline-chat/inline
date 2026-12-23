import AppKit
import AVFoundation
import Combine
import GRDB
import InlineKit
import InlineUI
import Logger
import UniformTypeIdentifiers

// MARK: - Overlay support

private final class VideoOverlayViewModel: ObservableObject {
  enum Icon {
    case none
    case play
    case downloadProgress
    case uploadProgress
  }

  struct State: Equatable {
    var icon: Icon
    var showsPlaceholder: Bool
    var progress: CGFloat
  }

  @Published private(set) var state: State

  init(initialState: State = .init(icon: .none, showsPlaceholder: true, progress: 0)) {
    state = initialState
  }

  func update(
    hasThumbnail: Bool,
    isPlaying: Bool,
    isDownloading: Bool,
    isUploading: Bool,
    downloadProgressFraction: Double,
    uploadProgressFraction: Double
  ) {
    let icon: Icon
    let progress: CGFloat
    if isUploading {
      icon = .uploadProgress
      progress = CGFloat(max(0, min(uploadProgressFraction, 1)))
    } else if isPlaying {
      // Also while it downloads: nothing is left to wait for.
      icon = .none
      progress = 0
    } else if isDownloading {
      icon = .downloadProgress
      progress = CGFloat(max(0, min(downloadProgressFraction, 1)))
    } else {
      // A click plays the video whether or not it is on disk.
      icon = .play
      progress = 0
    }

    let newState = State(icon: icon, showsPlaceholder: !hasThumbnail, progress: progress)
    if newState != state {
      state = newState
    }
  }
}

final class CircularTransferRingView: NSView {
  struct Configuration {
    var lineWidth: CGFloat
    var minVisibleProgress: CGFloat
    var rotationDuration: CFTimeInterval
    var ringInset: CGFloat
    var strokeColor: NSColor

    static let videoDefault = Configuration(
      lineWidth: 1.75,
      minVisibleProgress: 0.06,
      rotationDuration: 1.5,
      ringInset: 1,
      strokeColor: .white
    )
  }

  private enum Constants {
    static let rotationKey = "circularProgressRotation"
  }

  private let configuration: Configuration
  private let progressLayer = CAShapeLayer()
  private var displayedProgress: CGFloat

  init(configuration: Configuration = .videoDefault) {
    self.configuration = configuration
    displayedProgress = configuration.minVisibleProgress
    super.init(frame: .zero)
    wantsLayer = true
    // Placed by frame (the video overlay's and the document view's layout).
    translatesAutoresizingMaskIntoConstraints = true
    layer?.addSublayer(progressLayer)

    progressLayer.fillColor = NSColor.clear.cgColor
    progressLayer.strokeColor = configuration.strokeColor.cgColor
    progressLayer.lineWidth = configuration.lineWidth
    progressLayer.lineCap = .round
    progressLayer.strokeStart = 0
    progressLayer.strokeEnd = displayedProgress
  }

  @available(*, unavailable)
  required init?(coder: NSCoder) { fatalError("init(coder:) has not been implemented") }

  override var isHidden: Bool {
    didSet {
      if isHidden {
        resetProgress()
      }
      updateRotationAnimation()
    }
  }

  override func viewDidMoveToWindow() {
    super.viewDidMoveToWindow()
    updateRotationAnimation()
  }

  override func layout() {
    super.layout()
    updatePath()
  }

  func setProgress(_ progress: CGFloat) {
    let clamped = max(0, min(progress, 1))
    if clamped <= 0.0001 {
      displayedProgress = configuration.minVisibleProgress
    } else {
      let adjusted = max(configuration.minVisibleProgress, clamped)
      displayedProgress = max(displayedProgress, adjusted)
    }

    CATransaction.begin()
    CATransaction.setAnimationDuration(0.12)
    CATransaction.setAnimationTimingFunction(CAMediaTimingFunction(name: .linear))
    progressLayer.strokeEnd = displayedProgress
    CATransaction.commit()
    isHidden = false
  }

  func setStrokeColor(_ color: NSColor) {
    progressLayer.strokeColor = color.resolvedColor(with: effectiveAppearance).cgColor
  }

  private func updatePath() {
    progressLayer.frame = bounds

    let diameter = min(bounds.width, bounds.height)
    let radius = max(0, (diameter / 2) - (configuration.lineWidth / 2) - configuration.ringInset)
    let center = CGPoint(x: bounds.width / 2, y: bounds.height / 2)
    let path = CGMutablePath()
    path.addArc(
      center: center,
      radius: radius,
      startAngle: -.pi / 2,
      endAngle: (CGFloat.pi * 3) / 2,
      clockwise: false
    )
    progressLayer.path = path
  }

  private func resetProgress() {
    displayedProgress = configuration.minVisibleProgress
    progressLayer.strokeEnd = displayedProgress
  }

  private func updateRotationAnimation() {
    guard !isHidden, window != nil else {
      progressLayer.removeAnimation(forKey: Constants.rotationKey)
      return
    }

    guard progressLayer.animation(forKey: Constants.rotationKey) == nil else { return }

    let animation = CABasicAnimation(keyPath: "transform.rotation.z")
    animation.fromValue = 0
    animation.toValue = CGFloat.pi * 2
    animation.duration = configuration.rotationDuration
    animation.repeatCount = .infinity
    animation.timingFunction = CAMediaTimingFunction(name: .linear)
    progressLayer.add(animation, forKey: Constants.rotationKey)
  }
}

private final class VideoOverlayView: NSView {
  fileprivate let cancelButton: NSButton = {
    let button = NSButton()
    button.bezelStyle = .shadowlessSquare
    button.isBordered = false
    button.imagePosition = .imageOnly
    let config = NSImage.SymbolConfiguration(pointSize: 16, weight: .semibold)
    button.image = NSImage(systemSymbolName: "xmark", accessibilityDescription: "Cancel")?
      .withSymbolConfiguration(config)
    button.contentTintColor = .white
    button.setButtonType(.momentaryChange)
    button.focusRingType = .none
    return button
  }()

  private let onCancel: () -> Void
  private let backgroundCircle: NSView = {
    let view = NSView()
    view.wantsLayer = true
    view.layer?.cornerRadius = 24
    view.layer?.backgroundColor = NSColor.black.withAlphaComponent(0.5).cgColor
    return view
  }()

  private let playIcon: NSImageView = {
    let config = NSImage.SymbolConfiguration(pointSize: 22, weight: .medium)
    let image = NSImage(systemSymbolName: "play.fill", accessibilityDescription: "Play")?
      .withSymbolConfiguration(config)
    let iv = NSImageView(image: image ?? NSImage())
    iv.contentTintColor = .white
    return iv
  }()

  private let progressRing = CircularTransferRingView()

  private var cancellable: AnyCancellable?

  init(viewModel: VideoOverlayViewModel, onCancel: @escaping () -> Void) {
    self.onCancel = onCancel
    super.init(frame: .zero)

    addSubview(backgroundCircle)
    addSubview(playIcon)
    addSubview(progressRing)
    addSubview(cancelButton)
    progressRing.isHidden = true
    cancelButton.target = self
    cancelButton.action = #selector(handleCancel)

    // Applied in the same turn as the change (the video view updates its model on the main thread), starting with
    // the current state: hopping through the main queue would draw one frame with every icon showing, then the
    // right one.
    apply(state: viewModel.state)
    cancellable = viewModel.$state
      .sink { [weak self] state in
        self?.apply(state: state)
      }
  }

  @available(*, unavailable)
  required init?(coder _: NSCoder) {
    fatalError("init(coder:) has not been implemented")
  }

  private func apply(state: VideoOverlayViewModel.State) {
    switch state.icon {
    case .none:
      playIcon.isHidden = true
      progressRing.isHidden = true
    case .play:
      playIcon.isHidden = false
      progressRing.isHidden = true
    case .downloadProgress:
      playIcon.isHidden = true
      progressRing.setProgress(state.progress)
    case .uploadProgress:
      playIcon.isHidden = true
      progressRing.setProgress(state.progress)
    }

    progressRing.isHidden = !(state.icon == .downloadProgress || state.icon == .uploadProgress)
    cancelButton.isHidden = !(state.icon == .downloadProgress || state.icon == .uploadProgress)
    backgroundCircle.isHidden = state.icon == .none
  }

  @objc private func handleCancel() {
    onCancel()
  }

  override func setFrameSize(_ newSize: NSSize) {
    let changed = newSize != frame.size
    super.setFrameSize(newSize)
    if changed { needsLayout = true }
  }

  /// Everything centered: the 48 pt circle, the play icon at its own size, the 44 pt ring and the cancel button,
  /// which takes the whole circle so a near miss cancels instead of opening the video.
  override func layout() {
    super.layout()
    func center(_ view: NSView, _ size: NSSize) {
      let rect = NSRect(x: bounds.midX - size.width / 2, y: bounds.midY - size.height / 2, width: size.width, height: size.height)
      let frame = backingAlignedRect(view.frame(forAlignmentRect: rect), options: .alignAllEdgesNearest)
      if view.frame != frame { view.frame = frame }
    }
    center(backgroundCircle, NSSize(width: 48, height: 48))
    center(playIcon, playIcon.intrinsicContentSize)
    center(progressRing, NSSize(width: 44, height: 44))
    center(cancelButton, NSSize(width: 48, height: 48))
  }
}

private final class InlineAnimatedVideoPlayerView: NSView {
  private let playerLayer = AVPlayerLayer()
  private var player: AVPlayer?
  private var endObserver: NSObjectProtocol?
  private var currentURL: URL?

  override init(frame frameRect: NSRect) {
    super.init(frame: frameRect)
    wantsLayer = true
    layer?.masksToBounds = true
    playerLayer.videoGravity = .resizeAspectFill
    layer?.addSublayer(playerLayer)
    isHidden = true
  }

  @available(*, unavailable)
  required init?(coder: NSCoder) {
    fatalError("init(coder:) has not been implemented")
  }

  override func layout() {
    super.layout()
    playerLayer.frame = bounds
  }

  override func viewDidMoveToWindow() {
    super.viewDidMoveToWindow()
    if window == nil {
      player?.pause()
    } else {
      player?.play()
    }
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

  deinit {
    stop()
  }
}

/// Holds the layer of the video playing silently in the message, at its own size.
private final class InlineVideoLayerView: NSView {
  private var playerLayer: CALayer?

  init() {
    super.init(frame: .zero)
    wantsLayer = true
    layer?.masksToBounds = true
  }

  @available(*, unavailable)
  required init?(coder _: NSCoder) {
    fatalError("init(coder:) has not been implemented")
  }

  func show(_ playerLayer: CALayer) {
    clear()
    self.playerLayer = playerLayer
    layer?.addSublayer(playerLayer)
    placePlayerLayer()
  }

  func clear() {
    playerLayer?.removeFromSuperlayer()
    playerLayer = nil
  }

  override func setFrameSize(_ newSize: NSSize) {
    super.setFrameSize(newSize)
    placePlayerLayer()
  }

  private func placePlayerLayer() {
    guard let playerLayer, playerLayer.frame != bounds else { return }
    CATransaction.begin()
    CATransaction.setDisableActions(true)
    playerLayer.frame = bounds
    CATransaction.commit()
  }
}

/// How much of a video was played, drawn along the bottom of its picture.
private final class VideoPositionLineView: NSView {
  static let height: CGFloat = 3

  private let filled = CALayer()
  private var fraction: Double = 0

  init() {
    super.init(frame: .zero)
    wantsLayer = true
    layer?.backgroundColor = NSColor.black.withAlphaComponent(0.4).cgColor
    filled.backgroundColor = NSColor.white.cgColor
    layer?.addSublayer(filled)
    isHidden = true
  }

  @available(*, unavailable)
  required init?(coder _: NSCoder) {
    fatalError("init(coder:) has not been implemented")
  }

  /// Nil hides the line.
  func show(_ fraction: Double?) {
    isHidden = fraction == nil
    guard let fraction else { return }
    self.fraction = fraction
    placeFilled()
  }

  override func setFrameSize(_ newSize: NSSize) {
    super.setFrameSize(newSize)
    placeFilled()
  }

  private func placeFilled() {
    CATransaction.begin()
    CATransaction.setDisableActions(true)
    let width = bounds.width * fraction
    let isRightToLeft = userInterfaceLayoutDirection == .rightToLeft
    filled.frame = CGRect(x: isRightToLeft ? bounds.width - width : 0, y: 0, width: width, height: bounds.height)
    CATransaction.commit()
  }
}

final class NewVideoView: NSView {
  private let imageView: NSView = {
    let view = NSView()
    view.wantsLayer = true
    view.layer?.backgroundColor = NSColor.clear.cgColor
    return view
  }()

  private let imageLayer: CALayer = {
    let layer = CALayer()
    layer.contentsGravity = .resizeAspectFill
    return layer
  }()

  private let animatedPlayerView = InlineAnimatedVideoPlayerView()

  /// Where `inlinePlayer` shows, over the thumbnail and under the overlay.
  private let inlinePlayerView = InlineVideoLayerView()
  /// The silent player this message was chosen to show (`InlineVideoPlayback`).
  private var inlinePlayer: InlineVideoPlayer?
  private var inlineHasPicture = false
  private var inlineRemainingTime: Double?

  private let positionLine = VideoPositionLineView()
  private var positionKey: MediaPlaybackKey?
  private var positionCancellable: AnyCancellable?

  private let backgroundView: BasicView = {
    let view = BasicView()
    view.wantsLayer = true
    view.layer?.masksToBounds = true
    view.backgroundColor = .black.withAlphaComponent(0.1)
    return view
  }()

  private let tinyThumbnailBackgroundView: InlineTinyThumbnailBackgroundView = {
    let view = InlineTinyThumbnailBackgroundView()
    // It opts into constraints by default; here it is placed by frame (`layoutParts`).
    view.translatesAutoresizingMaskIntoConstraints = true
    return view
  }()

  /// Shows the message's video when it is on another site: that one has a picture, a player and a state of its own.
  private var remoteView: RemoteVideoView?

  private let overlayViewModel = VideoOverlayViewModel()
  private lazy var overlayView = VideoOverlayView(viewModel: overlayViewModel, onCancel: { [weak self] in
    self?.cancelActiveTransfer()
  })

  private var currentImage: NSImage?
  private var currentImageKey: String?
  private var imageLoadGeneration = 0
  private var isThumbnailLoading = false
  private var fullMessage: FullMessage
  private let roundsAllCorners: Bool
  private var isScrolling = false
  private var haveAddedImageView = false
  private let maskLayer = CAShapeLayer()
  var cornerRadiusReduction: CGFloat = 0 {
    didSet {
      updateCornerRadii()
      updateMasks()
    }
  }
  private var topLeftRadius: CGFloat = Theme.messageBubbleCornerRadius - 1
  private var topRightRadius: CGFloat = Theme.messageBubbleCornerRadius - 1
  private var bottomLeftRadius: CGFloat = Theme.messageBubbleCornerRadius - 1
  private var bottomRightRadius: CGFloat = Theme.messageBubbleCornerRadius - 1
  private var isDownloading = false
  private var downloadProgressCancellable: AnyCancellable?
  private var uploadProgressCancellable: AnyCancellable?
  private var uploadProgressBindingTask: Task<Void, Never>?
  private var uploadProgressLocalId: Int64?
  private var uploadProgressSnapshot: UploadProgressSnapshot?
  private var downloadProgressSnapshot: DownloadProgress?
  private var resolvedVideoLocalPath: String?
  private var suppressNextClick = false
  private enum ActiveTransfer {
    case uploading(videoLocalId: Int64, transactionId: String?, randomId: Int64?)
    case downloading(videoId: Int64)
  }

  private var activeTransfer: ActiveTransfer?

  private let durationBadgeBackground: NSView = {
    let view = NSView()
    view.wantsLayer = true
    view.layer?.backgroundColor = NSColor.black.withAlphaComponent(0.5).cgColor
    view.layer?.cornerRadius = 10
    view.layer?.cornerCurve = .continuous
    view.layer?.masksToBounds = true
    return view
  }()

  private let durationBadge: NSTextField = {
    let label = NSTextField(labelWithString: "")
    label.font = .systemFont(ofSize: 11, weight: .semibold)
    label.textColor = .white
    label.isBordered = false
    label.isEditable = false
    label.isSelectable = false
    label.alignment = .center
    label.lineBreakMode = .byClipping
    return label
  }()

  init(_ fullMessage: FullMessage, scrollState: MessageListScrollState, roundsAllCorners: Bool = false) {
    self.fullMessage = fullMessage
    self.roundsAllCorners = roundsAllCorners
    resolvedVideoLocalPath = fullMessage.videoInfo?.video.localPath
    isScrolling = scrollState.isScrolling
    super.init(frame: .zero)
    updateCornerRadii()
    setupView()
  }

  @available(*, unavailable)
  required init?(coder _: NSCoder) {
    fatalError("init(coder:) has not been implemented")
  }

  // MARK: - Public

  func update(with fullMessage: FullMessage) {
    let prev = self.fullMessage
    self.fullMessage = fullMessage
    if prev.videoInfo?.id != fullMessage.videoInfo?.id {
      resolvedVideoLocalPath = fullMessage.videoInfo?.video.localPath
    } else if let localPath = fullMessage.videoInfo?.video.localPath {
      resolvedVideoLocalPath = localPath
    }
    updateCornerRadii()
    updateMasks()
    updateRemoteVideo()
    updateTinyThumbnailBackground()
    syncUploadProgressBinding()
    syncPlaybackPosition()
    // Also when only its state changed: a message that was sending can play from now on.
    if window != nil { InlineVideoPlayback.shared.register(self) }

    let sameVideo = prev.videoInfo?.id == fullMessage.videoInfo?.id
    if sameVideo,
       prev.videoInfo?.thumbnail?.bestPhotoSize()?.localPath
       == fullMessage.videoInfo?.thumbnail?.bestPhotoSize()?.localPath {
      // Even if the thumbnail is unchanged, refresh overlay to reflect download/upload state changes.
      refreshDownloadFlags()
      updateDurationLabel()
      updateOverlay()
      requestAutoDownloadIfNeeded()
      updateAnimatedPlayback()
      return
    }

    clearDownloadProgressBinding(resetState: true)
    isDownloading = false
    activeTransfer = nil
    refreshDownloadFlags()
    // The same video's thumbnail, downloaded while its placeholder was on screen: it fades in over it.
    updateImage(fadesIn: sameVideo && currentImage == nil)
    updateDurationLabel()
    updateOverlay()
    requestAutoDownloadIfNeeded()
    updateAnimatedPlayback()
  }

  func setIsScrolling(_ isScrolling: Bool) {
    self.isScrolling = isScrolling
  }

  // MARK: - Setup

  private func setupView() {
    wantsLayer = true
    layer?.drawsAsynchronously = true
    layer?.shouldRasterize = true
    layer?.rasterizationScale = window?.backingScaleFactor ?? 2.0
    translatesAutoresizingMaskIntoConstraints = false

    // Placed by frame (`layoutParts`).
    addSubview(tinyThumbnailBackgroundView)
    addSubview(backgroundView)
    tinyThumbnailBackgroundView.onVisibilityChange = { [weak self] isVisible in
      guard let self, currentImage == nil else { return }
      backgroundView.isHidden = isVisible
    }
    addSubview(overlayView)
    addSubview(animatedPlayerView, positioned: .below, relativeTo: overlayView)
    inlinePlayerView.alphaValue = 0
    addSubview(inlinePlayerView, positioned: .below, relativeTo: overlayView)
    addSubview(positionLine)
    addSubview(durationBadgeBackground)
    addSubview(durationBadge)
    updateRemoteVideo()
    layoutParts()

    updateTinyThumbnailBackground()
    // Waits for the message view to give it a frame (`setFrameSize`), which says which size to load.
    updateImage()
    setupMasks()
    setupClickGesture()
    syncUploadProgressBinding()
    syncPlaybackPosition()
    updateDurationLabel()
    updateOverlay()
    updateAnimatedPlayback()
  }

  private func updateRemoteVideo() {
    guard let remote = fullMessage.message.remoteVideo else {
      remoteView?.removeFromSuperview()
      remoteView = nil
      return
    }
    let view = remoteView ?? RemoteVideoView(frame: .zero)
    if remoteView == nil {
      remoteView = view
      addSubview(view, positioned: .above, relativeTo: overlayView)
      layoutParts()
      updateRasterization()
    }
    view.show(remote)
  }

  private func addImageViewIfNeeded() {
    guard !haveAddedImageView else { return }
    haveAddedImageView = true
    addSubview(imageView, positioned: .below, relativeTo: animatedPlayerView)
    imageView.layer?.addSublayer(imageLayer)
    layoutParts()
  }

  /// Set for a message's single video, whose frame a caption or link preview can widen past the video's aspect: the
  /// picture is then fitted and centered over its blurred thumbnail (`MessageSizeCalculator.mediaContentRect`).
  /// Album tiles keep filling (cropping to) their frames.
  var fitsPictureToFrame = false {
    didSet {
      guard fitsPictureToFrame != oldValue else { return }
      layoutParts()
      updateImageLayerFrame()
    }
  }

  private var naturalPictureSize: CGSize? {
    MessageSizeCalculator.naturalVideoSize(fullMessage)
  }

  /// The picture's rect when it is fitted inside a wider frame, else nil (it fills the frame and its bleed).
  private func fittedPictureRect() -> NSRect? {
    guard fitsPictureToFrame else { return nil }
    let rect = MessageSizeCalculator.mediaContentRect(naturalSize: naturalPictureSize, in: bounds)
    return rect == bounds ? nil : rect
  }

  /// Set when this video reaches the bubble's bottom edge: the picture continues past the view's
  /// bounds into the tail, and the badge and controls stay on the bubble's body.
  var bubbleBleed: MessageBubbleTailGeometry.MediaBleed? {
    didSet {
      guard bubbleBleed != oldValue else { return }
      updateRasterization()
      layoutParts()
      updateMasks()
    }
  }

  /// A rasterized layer would cut the picture off at the view's bounds when it bleeds into the tail, and would be
  /// rendered again for every frame of a video playing in it.
  private func updateRasterization() {
    let rasterizes = bubbleBleed == nil && inlinePlayer == nil && animatedPlayerView.isHidden && remoteView == nil
    if layer?.shouldRasterize != rasterizes { layer?.shouldRasterize = rasterizes }
  }

  /// The picture layers (thumbnail, placeholder, player, image) full height and past the leading and trailing edges
  /// by the bubble bleed (mirrored in right-to-left, as their constraints were); the overlay on the view; the duration
  /// badge 8 pt in from the top leading corner, 20 pt tall, the label 6 pt inside it.
  private func layoutParts() {
    let size = bounds.size
    let rightToLeft = userInterfaceLayoutDirection == .rightToLeft
    let leadingBleed = bubbleBleed?.leadingBleed ?? 0
    let trailingBleed = bubbleBleed?.trailingBleed ?? 0
    let left = rightToLeft ? trailingBleed : leadingBleed
    let right = rightToLeft ? leadingBleed : trailingBleed
    let bleedFrame = NSRect(x: -left, y: 0, width: size.width + left + right, height: size.height)
    let pictureFrame = fittedPictureRect() ?? bleedFrame
    for view in [tinyThumbnailBackgroundView, backgroundView] where view.frame != bleedFrame {
      view.frame = bleedFrame
    }
    for view in [animatedPlayerView, inlinePlayerView, imageView] where view.frame != pictureFrame {
      view.frame = pictureFrame
    }
    if let remoteView, remoteView.frame != pictureFrame { remoteView.frame = pictureFrame }
    let line = VideoPositionLineView.height
    let lineFrame = NSRect(
      x: pictureFrame.minX, y: isFlipped ? pictureFrame.maxY - line : pictureFrame.minY,
      width: pictureFrame.width, height: line
    )
    if positionLine.frame != lineFrame { positionLine.frame = lineFrame }
    let overlayFrame = NSRect(origin: .zero, size: size)
    if overlayView.frame != overlayFrame { overlayView.frame = overlayFrame }

    let label = durationBadge.intrinsicContentSize
    let badge = NSRect(
      x: rightToLeft ? size.width - 8 - (label.width + 12) : 8,
      y: isFlipped ? 8 : size.height - 8 - 20,
      width: label.width + 12,
      height: 20
    )
    let badgeFrame = backingAlignedRect(badge, options: .alignAllEdgesNearest)
    if durationBadgeBackground.frame != badgeFrame { durationBadgeBackground.frame = badgeFrame }
    let labelRect = NSRect(
      x: badge.minX + 6, y: badge.midY - label.height / 2, width: label.width, height: label.height
    )
    let labelFrame = backingAlignedRect(durationBadge.frame(forAlignmentRect: labelRect), options: .alignAllEdgesNearest)
    if durationBadge.frame != labelFrame { durationBadge.frame = labelFrame }
  }

  // MARK: - Image loading

  /// The thumbnail's file (or link), its cache key, and the key of its decode at the view's size.
  private func thumbnailRequest() -> (size: PhotoSize, url: URL?, cacheKey: String, preparedKey: String)? {
    guard let thumb = fullMessage.videoInfo?.thumbnail, let size = thumb.bestPhotoSize() else { return nil }
    let videoId = fullMessage.videoInfo?.video.id ?? thumb.id
    let cacheKey = "video-thumb-\(videoId)"
    let url: URL? =
      (size.localPath.flatMap { FileCache.getUrl(for: .photos, localPath: $0) }) ??
      (size.cdnUrl.flatMap { URL(string: $0) })
    let targetSize = preferredThumbnailTargetSize(from: size)
    let preparedKey = url.map {
      ImageCacheManager.cacheKey(for: $0, cacheKey: cacheKey, targetSize: targetSize, scale: backingScale)
    } ?? cacheKey
    return (size, url, cacheKey, preparedKey)
  }

  /// The prepared key last requested, so a new frame size loads the thumbnail at that size (as the list prewarms it).
  private var requestedThumbnailKey: String?

  /// Shows the thumbnail the frame calls for. A local file is decoded before the frame is drawn when it can be
  /// (`ImageCacheManager`), so a chat opens with its videos in place; one that arrives on a later turn, or that
  /// `fadesIn` (it finished downloading under the placeholder), fades in over the blurred thumbnail.
  private func updateImage(fadesIn: Bool = false) {
    imageLoadGeneration += 1
    let generation = imageLoadGeneration

    guard let thumb = fullMessage.videoInfo?.thumbnail, let request = thumbnailRequest() else {
      requestedThumbnailKey = nil
      isThumbnailLoading = false
      updateOverlay()
      return
    }
    let size = request.size
    let cacheKey = request.cacheKey
    let url = request.url
    let preparedCacheKey = request.preparedKey

    // Before the message view places it, the view would guess a size, decode it, and keep that decode.
    guard bounds.width > 0, bounds.height > 0 else {
      requestedThumbnailKey = nil
      return
    }
    requestedThumbnailKey = preparedCacheKey
    let targetSize = preferredThumbnailTargetSize(from: size)
    let scale = backingScale

    if let url,
       let cached = ImageCacheManager.shared.cachedImage(
         for: url,
         cacheKey: cacheKey,
         targetSize: targetSize,
         scale: scale
       ) {
      addImageViewIfNeeded()
      setImage(cached, key: preparedCacheKey)
      updateOverlay()
      return
    }

    // If we only have a CDN URL, kick off a background download so FileCache writes a localPath for future views.
    // NOTE: Unlike NewPhotoView, this path still relies on the incoming thumbnail data; investigate why
    // thumbnail localPath isn’t always persisted/used the same way as photos.
    if size.localPath == nil, let thumbnail = fullMessage.videoInfo?.thumbnail {
      Task.detached { [message = fullMessage.message] in
        await FileCache.shared.download(photo: thumbnail, reloadMessageOnFinish: message)
      }
    }

    guard let url else {
      // Kick off download so next refresh can use local path
      isThumbnailLoading = true
      updateOverlay()
      Task.detached { [thumb, message = fullMessage.message] in
        await FileCache.shared.download(photo: thumb, reloadMessageOnFinish: message)
      }
      return
    }

    // Avoid reload/flicker if we already set this image for this key
    if currentImageKey == preparedCacheKey {
      isThumbnailLoading = false
      updateOverlay()
      return
    }

    isThumbnailLoading = false
    var isLoading = true
    defer { isLoading = false }

    ImageCacheManager.shared.image(
      for: url,
      loadSync: !isScrolling && !inLiveResize,
      cacheKey: cacheKey,
      targetSize: targetSize,
      scale: scale
    ) { [weak self] image in
      guard let self else { return }
      guard self.imageLoadGeneration == generation else { return }

      self.isThumbnailLoading = false
      guard let image else {
        self.updateOverlay()
        return
      }

      self.addImageViewIfNeeded()
      // Called back before `image` returned: the thumbnail is drawn in the same frame as the view.
      if self.currentImage == nil, fadesIn || !isLoading, !self.tinyThumbnailBackgroundView.isHidden {
        self.animateImageTransition(to: image, key: preparedCacheKey)
      } else {
        self.setImage(image, key: preparedCacheKey)
        self.updateOverlay()
      }
    }
  }

  private var backingScale: CGFloat {
    window?.backingScaleFactor ?? NSScreen.main?.backingScaleFactor ?? 2
  }

  private func preferredThumbnailTargetSize(from size: PhotoSize) -> CGSize {
    if bounds.width > 0, bounds.height > 0 {
      return fittedPictureRect()?.size ?? bounds.size
    }

    guard let width = size.width,
          let height = size.height
    else {
      return CGSize(width: 320, height: 320)
    }

    return MessageSizeCalculator.shared.calculatePhotoSize(
      width: CGFloat(width),
      height: CGFloat(height),
      parentAvailableWidth: 320,
      hasCaption: fullMessage.message.text?.isEmpty == false
    )
  }

  private func updateTinyThumbnailBackground() {
    tinyThumbnailBackgroundView.setPhoto(fullMessage.videoInfo?.thumbnail, renderNow: !isScrolling && !inLiveResize)
    if currentImage == nil {
      backgroundView.isHidden = tinyThumbnailBackgroundView.isShowingThumbnail
    }
  }

  private func setImage(_ image: NSImage, key: String?) {
    currentImage = image
    currentImageKey = key
    imageLayer.contents = image
    updateImageLayerFrame()
  }

  private func animateImageTransition(to image: NSImage, key: String?) {
    // Avoid re-animating if we already have this image set
    if currentImageKey == key { return }

    if currentImage == nil {
      imageView.alphaValue = 0.0
      setImage(image, key: key)
      needsLayout = true
      layoutSubtreeIfNeeded()

      // Mark thumbnail loading as finished before animation to avoid spinner flash
      isThumbnailLoading = false
      DispatchQueue.main.async {
        NSAnimationContext.runAnimationGroup { context in
          context.duration = 0.22
          context.allowsImplicitAnimation = true
          context.timingFunction = CAMediaTimingFunction(name: .easeOut)
          self.imageView.animator().alphaValue = 1.0
        } completionHandler: {
          self.updateOverlay()
        }
      }
    } else {
      // When replacing an existing image, avoid fade to prevent flicker.
      setImage(image, key: key)
      isThumbnailLoading = false
      updateOverlay()
    }
  }

  fileprivate func imageLocalUrl() -> URL? {
    guard let size = fullMessage.videoInfo?.thumbnail?.bestPhotoSize(),
          let localPath = size.localPath
    else { return nil }

    return FileCache.getUrl(for: .photos, localPath: localPath)
  }

  fileprivate func videoLocalUrl() -> URL? {
    if let localPath = fullMessage.videoInfo?.video.localPath ?? resolvedVideoLocalPath {
      return FileCache.getUrl(for: .videos, localPath: localPath)
    }

    return nil
  }

  fileprivate func hasLocalVideoFile() -> Bool {
    guard let local = videoLocalUrl() else { return false }
    return FileManager.default.fileExists(atPath: local.path)
  }

  private var shouldPlayAnimatedInline: Bool {
    fullMessage.videoInfo?.video.isAnimated == true
  }

  var canSaveAsGIF: Bool {
    fullMessage.videoInfo?.video.isAnimated == true
      && fullMessage.videoInfo?.video.hasAudio != true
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
      updateRasterization()
      return
    }

    animatedPlayerView.isHidden = false
    updateRasterization()
    animatedPlayerView.play(url: local)
  }

  // MARK: - Helpers

  private func setupMasks() {
    wantsLayer = true
    layer?.mask = maskLayer
    updateMasks()
  }

  private func updateMasks() {
    guard bounds.width > 0, bounds.height > 0 else { return }
    maskLayer.frame = bounds
    maskLayer.path = bubbleBleed?.maskPath(in: bounds, isYUp: true) ?? createRoundedRectPath(for: bounds)
    // Grows past the bubble underneath by half a point, so its color can't fringe the edge.
    maskLayer.strokeColor = bubbleBleed == nil ? nil : NSColor.black.cgColor
    maskLayer.lineWidth = bubbleBleed == nil ? 0 : 1
  }

  private func updateCornerRadii() {
    let hasText = fullMessage.message.text?.isEmpty == false
    let hasTopHeader = fullMessage.message.repliedToMessageId != nil
      || fullMessage.message.hasForwardHeader
    let bubbleRadius = max(0, Theme.messageBubbleCornerRadius - 1 - cornerRadiusReduction)

    if roundsAllCorners {
      topLeftRadius = bubbleRadius
      topRightRadius = bubbleRadius
      bottomLeftRadius = bubbleRadius
      bottomRightRadius = bubbleRadius
      return
    }

    let topRadius = hasTopHeader ? 0 : bubbleRadius

    topLeftRadius = topRadius
    topRightRadius = topRadius

    if hasText {
      bottomLeftRadius = 0.0
      bottomRightRadius = 0.0
    } else {
      bottomLeftRadius = bubbleRadius
      bottomRightRadius = bubbleRadius
    }
  }

  private func createRoundedRectPath(for rect: CGRect) -> CGPath {
    let path = CGMutablePath()
    let width = rect.width
    let height = rect.height

    if width <= 0 || height <= 0 {
      return path
    }

    // AppKit coordinate system: origin is bottom-left.
    path.move(to: CGPoint(x: bottomLeftRadius, y: 0))
    path.addLine(to: CGPoint(x: width - bottomRightRadius, y: 0))
    path.addArc(
      center: CGPoint(x: width - bottomRightRadius, y: bottomRightRadius),
      radius: bottomRightRadius,
      startAngle: CGFloat(3 * Double.pi / 2),
      endAngle: 0,
      clockwise: false
    )
    path.addLine(to: CGPoint(x: width, y: height - topRightRadius))
    path.addArc(
      center: CGPoint(x: width - topRightRadius, y: height - topRightRadius),
      radius: topRightRadius,
      startAngle: 0,
      endAngle: CGFloat(Double.pi / 2),
      clockwise: false
    )
    path.addLine(to: CGPoint(x: topLeftRadius, y: height))
    path.addArc(
      center: CGPoint(x: topLeftRadius, y: height - topLeftRadius),
      radius: topLeftRadius,
      startAngle: CGFloat(Double.pi / 2),
      endAngle: CGFloat(Double.pi),
      clockwise: false
    )
    path.addLine(to: CGPoint(x: 0, y: bottomLeftRadius))
    path.addArc(
      center: CGPoint(x: bottomLeftRadius, y: bottomLeftRadius),
      radius: bottomLeftRadius,
      startAngle: CGFloat(Double.pi),
      endAngle: CGFloat(3 * Double.pi / 2),
      clockwise: false
    )

    path.closeSubpath()
    return path
  }

  private func updateImageLayerFrame() {
    CATransaction.begin()
    CATransaction.setDisableActions(true)
    imageLayer.frame = imageView.bounds
    CATransaction.commit()
  }

  private func updateDurationLabel() {
    if !Thread.isMainThread {
      DispatchQueue.main.async { [weak self] in
        self?.updateDurationLabel()
      }
      return
    }
    // The badge's width follows its text (`layoutParts`).
    defer { needsLayout = true }

    if remoteView != nil {
      durationBadge.isHidden = true
      durationBadgeBackground.isHidden = true
      return
    }

    if isPendingUpload() {
      durationBadge.isHidden = false
      durationBadgeBackground.isHidden = false
      if let uploadProgressSnapshot {
        switch uploadProgressSnapshot.stage {
        case .processing:
          durationBadge.stringValue = String(localized: "Processing")
        case .uploading, .completed:
          durationBadge.stringValue = uploadProgressLabel(uploadProgressSnapshot)
        case .failed:
          durationBadge.stringValue = uploadProgressSnapshot.pendingRetryDescription ?? ""
        }
      } else {
        durationBadge.stringValue = String(localized: "Processing")
      }
      return
    }

    if let inlineRemainingTime {
      durationBadge.isHidden = false
      durationBadgeBackground.isHidden = false
      durationBadge.stringValue = formatDuration(seconds: Int(inlineRemainingTime.rounded(.up)))
      return
    }

    if isDownloadInFlight(), let downloadProgressSnapshot = currentDownloadProgressSnapshot() {
      durationBadge.isHidden = false
      durationBadgeBackground.isHidden = false
      durationBadge.stringValue = downloadProgressLabel(downloadProgressSnapshot)
      return
    }

    if shouldPlayAnimatedInline {
      durationBadge.isHidden = true
      durationBadgeBackground.isHidden = true
      return
    }

    guard let durationSeconds = fullMessage.videoInfo?.video.duration, durationSeconds > 0 else {
      durationBadge.isHidden = true
      durationBadgeBackground.isHidden = true
      return
    }

    durationBadge.isHidden = false
    durationBadgeBackground.isHidden = false
    durationBadge.stringValue = formatDuration(seconds: durationSeconds)
  }

  private func formatDuration(seconds: Int) -> String {
    let mins = seconds / 60
    let secs = seconds % 60
    if mins >= 60 {
      let hours = mins / 60
      let remMins = mins % 60
      return String(format: "%d:%02d:%02d", hours, remMins, secs)
    } else {
      return String(format: "%d:%02d", mins, secs)
    }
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
    // Neither a stored GIF nor a video on another site is uploaded.
    fullMessage.message.status == .sending && fullMessage.videoInfo?.video.cdnUrl == nil
      && fullMessage.message.unsentGifID == nil && fullMessage.message.remoteVideo == nil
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

  private func updateOverlay() {
    if !Thread.isMainThread {
      DispatchQueue.main.async { [weak self] in self?.updateOverlay() }
      return
    }

    if remoteView != nil {
      overlayView.isHidden = true
      backgroundView.isHidden = false
      return
    }

    let hasThumb = currentImage != nil
    let isVideoDownloaded = hasLocalVideoFile()

    if isVideoDownloaded {
      // Prevent any new download attempts once we have the file locally.
      isDownloading = false
      clearDownloadProgressBinding(resetState: true)
    }

    let isUploading = isPendingUpload()
      || uploadProgressSnapshot?.stage == .processing
      || uploadProgressSnapshot?.stage == .uploading
    let uploadProgressFraction = uploadProgressSnapshot?.fractionCompleted ?? 0
    let globalDownloadActive = fullMessage.videoInfo
      .map { FileDownloader.shared.isVideoDownloadActive(videoId: $0.id) } ?? false

    let downloading = (!isVideoDownloaded) && (isDownloading || globalDownloadActive)
    if downloading, let videoId = fullMessage.videoInfo?.id {
      bindDownloadProgressIfNeeded(videoId: videoId)
    }
    let shouldHideAnimatedOverlay = shouldPlayAnimatedInline && isVideoDownloaded && !isUploading && !downloading
    if overlayView.isHidden != shouldHideAnimatedOverlay {
      overlayView.isHidden = shouldHideAnimatedOverlay
    }

    overlayViewModel.update(
      hasThumbnail: hasThumb,
      isPlaying: inlineHasPicture,
      isDownloading: downloading,
      isUploading: isUploading,
      downloadProgressFraction: currentDownloadProgressSnapshot()?.progress ?? 0,
      uploadProgressFraction: uploadProgressFraction
    )

    backgroundView.isHidden = hasThumb || tinyThumbnailBackgroundView.isShowingThumbnail

    switch overlayViewModel.state.icon {
    case .downloadProgress:
      if let videoId = fullMessage.videoInfo?.id {
        activeTransfer = .downloading(videoId: videoId)
      } else {
        activeTransfer = nil
      }
    case .uploadProgress:
      if let videoLocalId = fullMessage.videoInfo?.video.id {
        activeTransfer = .uploading(
          videoLocalId: videoLocalId,
          transactionId: fullMessage.message.transactionId,
          randomId: fullMessage.message.randomId
        )
      } else {
        activeTransfer = nil
      }
    default:
      activeTransfer = nil
    }

    updateAnimatedPlayback()
  }

  private func refreshDownloadFlags() {
    // Clear stale downloading state if the file is already present locally.
    if let local = videoLocalUrl(), FileManager.default.fileExists(atPath: local.path) {
      isDownloading = false
      clearDownloadProgressBinding(resetState: true)
    }
  }

  private func bindDownloadProgressIfNeeded(videoId: Int64) {
    guard downloadProgressCancellable == nil else { return }

    if downloadProgressSnapshot == nil {
      downloadProgressSnapshot = currentDownloadProgressSnapshot()
      updateDurationLabel()
    }

    downloadProgressCancellable = FileDownloader.shared.videoProgressPublisher(videoId: videoId)
      .receive(on: DispatchQueue.main)
      .sink { [weak self] _ in
        // A download that only a player was waiting on stops with it and reports no failure.
        guard let self, fullMessage.videoInfo?.id == videoId,
              !FileDownloader.shared.isVideoDownloadActive(videoId: videoId)
        else { return }
        clearDownloadProgressBinding(resetState: true)
        activeTransfer = nil
        updateDurationLabel()
        updateOverlay()
      } receiveValue: { [weak self] progress in
        guard let self else { return }
        guard self.fullMessage.videoInfo?.id == videoId, progress.id == "video_\(videoId)" else { return }

        if let local = self.videoLocalUrl(), FileManager.default.fileExists(atPath: local.path) {
          self.isDownloading = false
          self.clearDownloadProgressBinding(resetState: true)
          self.activeTransfer = nil
          self.updateDurationLabel()
          self.updateOverlay()
          return
        }

        if progress.error == nil {
          self.downloadProgressSnapshot = progress
          self.updateDurationLabel()
        }

        if progress.error != nil {
          self.isDownloading = false
          self.clearDownloadProgressBinding(resetState: true)
          self.activeTransfer = nil
          self.updateDurationLabel()
          self.updateOverlay()
          return
        }

        self.updateOverlay()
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

  // MARK: - Click / Preview

  private func setupClickGesture() {
    let click = NSClickGestureRecognizer(target: self, action: #selector(handleClick(_:)))
    click.delegate = self
    addGestureRecognizer(click)
    MessageGestureTrace.debug("NewVideoView.setupClickGesture added=click")
  }

  @objc private func handleClick(_ gesture: NSClickGestureRecognizer) {
    MessageGestureTrace.debug(
      "NewVideoView.handleClick state=\(gesture.state.rawValue) point=\(MessageGestureTrace.point(gesture.location(in: self)))"
    )
    gesture.state == .ended ? handleClickAction() : ()
  }

  private func handleClickAction() {
    if suppressNextClick {
      suppressNextClick = false
      // Only the second half of a double-click on ✕, which must not restart the transfer: a later click does.
      if let event = NSApp.currentEvent, event.type == .leftMouseUp, event.clickCount > 1 {
        MessageGestureTrace.debug("NewVideoView.handleClickAction result=suppressed")
        return
      }
    }

    MessageGestureTrace.debug("NewVideoView.handleClickAction action=openVideo")
    openVideo()
  }

  /// Plays the video in the viewer at once, from its file or while it downloads.
  @objc func openVideo(_: Any? = nil) {
    if let remoteView, let remote = fullMessage.message.remoteVideo {
      switch remoteView.state {
      case let .shown(file) where file.usedCacheFile != nil: VideoViewerController.open(file: file, from: window)
      case .shown:
        // It plays on after its file was removed for its age. The viewer needs a new one.
        RemoteVideoConsent.ask(for: remote, over: window) { [weak self] in
          guard self?.fullMessage.message.remoteVideo == remote else { return }
          self?.remoteView?.load { VideoViewerController.open(file: $0, from: self?.window) }
        }
      case .waiting, .failed:
        RemoteVideoConsent.ask(for: remote, over: window) { [weak self] in
          // The row may show another message by now.
          if self?.fullMessage.message.remoteVideo == remote { self?.remoteView?.load() }
        }
      case .loading: break
      }
      return
    }
    // One still being sent plays from its file only.
    guard let video = currentVideoInfo, hasLocalVideoFile() || !isPendingUpload() else { return }
    VideoViewerController.open(
      video: video,
      message: fullMessage.message,
      title: fullMessage.senderInfo?.user.displayName,
      thumbnail: currentImage,
      from: window
    )
  }

  /// The message's video with the file this view knows of, which a download can report before the message does.
  private var currentVideoInfo: VideoInfo? {
    guard var info = fullMessage.videoInfo else { return nil }
    if info.video.localPath == nil { info.video.localPath = resolvedVideoLocalPath }
    return info
  }

  override func layout() {
    super.layout()
    layoutParts()
    updateMasks()
    updateImageLayerFrame()
  }

  override func setFrameSize(_ newSize: NSSize) {
    super.setFrameSize(newSize)
    layoutParts()
    updateMasks()
    updateImageLayerFrame()
    // The first frame, or a new size (an album tile, a wider window): load the thumbnail at it. A window resizing
    // live scales the one it has until it ends.
    guard requestedThumbnailKey == nil || !inLiveResize else { return }
    reloadThumbnailIfSizeChanged()
  }

  override func viewDidEndLiveResize() {
    super.viewDidEndLiveResize()
    reloadThumbnailIfSizeChanged()
  }

  private func reloadThumbnailIfSizeChanged() {
    guard bounds.width > 0, bounds.height > 0, thumbnailRequest()?.preparedKey != requestedThumbnailKey else { return }
    updateImage()
  }

  override func viewDidChangeBackingProperties() {
    super.viewDidChangeBackingProperties()
    let scale = window?.backingScaleFactor ?? 2.0
    imageLayer.contentsScale = scale
    layer?.rasterizationScale = scale
  }

  deinit {
    animatedPlayerView.stop()
    clearDownloadProgressBinding(resetState: true)
    clearUploadProgressBinding(resetState: true)
  }

  override func viewDidMoveToSuperview() {
    super.viewDidMoveToSuperview()

    if superview == nil {
      stopInlineVideo()
      animatedPlayerView.stop()
      animatedPlayerView.isHidden = true
      updateRasterization()
      clearDownloadProgressBinding(resetState: false, resetActivity: false)
      clearUploadProgressBinding(resetState: false)
    } else {
      syncUploadProgressBinding()
      if isDownloadInFlight(), let videoId = fullMessage.videoInfo?.id {
        bindDownloadProgressIfNeeded(videoId: videoId)
      }
      requestAutoDownloadIfNeeded()
      updateDurationLabel()
      updateOverlay()
      updateAnimatedPlayback()
    }
  }

  override func viewDidMoveToWindow() {
    super.viewDidMoveToWindow()
    updateAnimatedPlayback()
    if window == nil {
      stopInlineVideo()
    } else {
      InlineVideoPlayback.shared.register(self)
    }
  }

  private func requestAutoDownloadIfNeeded() {
    guard superview != nil else { return }
    guard let videoInfo = fullMessage.videoInfo else { return }
    guard videoInfo.video.cdnUrl?.isEmpty == false else { return }
    guard videoLocalUrl().flatMap({ FileManager.default.fileExists(atPath: $0.path) }) != true else { return }
    guard !FileDownloader.shared.isVideoDownloadActive(videoId: videoInfo.id) else { return }

    let sizeBytes = videoInfo.video.size.map(Int64.init)
    guard AutoDownloadPolicy.shouldDownload(kind: .media, sizeBytes: sizeBytes) else {
      if AutoDownloadPolicy.shouldPreloadVideoStart(sizeBytes: sizeBytes) {
        FileDownloader.shared.preloadVideoStart(videoInfo, for: fullMessage.message)
      }
      return
    }

    ensureVideoAvailable(priority: .visible) { result in
      if case let .failure(error) = result, !FileDownloader.isCancellation(error) {
        Log.shared.error("Failed to auto-download video", error: error)
      }
    }
  }

  private func cancelActiveTransfer() {
    guard let activeTransfer else {
      MessageGestureTrace.debug("NewVideoView.cancelActiveTransfer result=noActiveTransfer")
      return
    }
    suppressNextClick = true
    MessageGestureTrace.debug("NewVideoView.cancelActiveTransfer action=cancel suppressNextClick=true")

    switch activeTransfer {
    case let .downloading(videoId):
      FileDownloader.shared.cancelVideoDownload(videoId: videoId)
      InlineVideoPlayback.shared.skip(self)
      guard !FileDownloader.shared.isVideoDownloadActive(videoId: videoId) else { return }
      isDownloading = false
      clearDownloadProgressBinding(resetState: true)
      updateDurationLabel()
      updateOverlay()

    case .uploading:
      guard PendingMessageCanceller.cancel(fullMessage) else { return }

      isDownloading = false
      clearDownloadProgressBinding(resetState: true)
      updateDurationLabel()
      updateOverlay()
    }
  }
}

// MARK: - Silent playback in the chat

extension NewVideoView: InlineVideoHost {
  var inlineVideoItem: InlineVideoItem? {
    guard !isPendingUpload(), let currentVideoInfo else { return nil }
    return InlineVideoItem(video: currentVideoInfo, message: fullMessage.message)
  }

  func inlineVideoVisibility() -> InlineVideoVisibility? {
    guard let window, !isHiddenOrHasHiddenAncestor,
          window.isKeyWindow && window.occlusionState.contains(.visible) || InlineVideoPlayback.isBackgroundHarness
    else { return nil }
    // The timeline list moves its rows without a scroll view.
    var ancestor = superview
    while let current = ancestor {
      if let list = current as? InlineVideoViewport { return list.inlineVideoVisibility(of: self) }
      ancestor = current.superview
    }
    guard let scrollView = enclosingScrollView else {
      return InlineVideoVisibility(picture: convert(bounds, to: nil), viewport: window.contentLayoutRect)
    }
    let clipView = scrollView.contentView
    let insets = scrollView.contentInsets
    var viewport = clipView.bounds
    viewport.origin.y += clipView.isFlipped ? insets.top : insets.bottom
    viewport.size.height = max(0, viewport.height - insets.top - insets.bottom)
    return InlineVideoVisibility(picture: convert(bounds, to: clipView), viewport: viewport)
  }

  func inlineVideoDidStart(_ player: InlineVideoPlayer) {
    inlinePlayer = player
    updateRasterization()
    inlinePlayerView.alphaValue = 0
    inlinePlayerView.show(player.layer)
    player.onRemainingTime = { [weak self, weak player] seconds in
      guard let self, let player, inlinePlayer === player, inlineHasPicture else { return }
      inlineRemainingTime = seconds
      updateDurationLabel()
    }
    player.onFirstFrame = { [weak self, weak player] in
      guard let self, let player, inlinePlayer === player else { return }
      inlineHasPicture = true
      inlinePlayerView.alphaValue = 1
      if player.duration > 0 { inlineRemainingTime = max(0, player.duration - player.currentTime) }
      updateDurationLabel()
      updateOverlay()
      updatePositionLine()
    }
  }

  private func stopInlineVideo() {
    InlineVideoPlayback.shared.unregister(self)
    // A view that unregisters is no longer told that its player stopped.
    if inlinePlayer != nil { inlineVideoDidStop() }
  }

  func inlineVideoDidStop() {
    inlinePlayer = nil
    inlineHasPicture = false
    inlineRemainingTime = nil
    inlinePlayerView.alphaValue = 0
    inlinePlayerView.clear()
    updateRasterization()
    updateDurationLabel()
    updateOverlay()
    updatePositionLine()
  }

  /// Follows where the message's video was left, for the line along its bottom.
  private func syncPlaybackPosition() {
    let key = fullMessage.videoInfo.flatMap { MediaPlaybackKey(video: $0, in: fullMessage.message) }
    guard key != positionKey else { return }
    positionKey = key
    positionCancellable = key.map { key in
      MediaPlaybackPositionStore.shared.changes
        .filter { $0 == key }
        .sink { [weak self] _ in self?.updatePositionLine() }
    }
    updatePositionLine()
  }

  private func updatePositionLine() {
    let position = inlineHasPicture ? nil : positionKey.flatMap { MediaPlaybackPositionStore.shared.position(for: $0) }
    positionLine.show(position?.fraction)
  }
}

/// A list that moves its rows without an `NSScrollView`, so only it knows what shows.
@MainActor
protocol InlineVideoViewport: AnyObject {
  func inlineVideoVisibility(of view: NSView) -> InlineVideoVisibility?
}

// MARK: - Gesture Delegate

extension NewVideoView: NSGestureRecognizerDelegate {
  func gestureRecognizer(_ gestureRecognizer: NSGestureRecognizer, shouldAttemptToRecognizeWith event: NSEvent) -> Bool {
    // Prevent the main click recognizer from firing when the cancel button is clicked.
    let locationInSelf = convert(event.locationInWindow, from: nil)
    let locationInOverlay = overlayView.convert(locationInSelf, from: self)
    if overlayView.hitTest(locationInOverlay) === overlayView.cancelButton {
      MessageGestureTrace.debug(
        "NewVideoView.delegate.shouldAttempt recognizer=\(type(of: gestureRecognizer)) point=\(MessageGestureTrace.point(locationInSelf)) allow=false reason=cancelButton"
      )
      return false
    }
    MessageGestureTrace.debug(
      "NewVideoView.delegate.shouldAttempt recognizer=\(type(of: gestureRecognizer)) point=\(MessageGestureTrace.point(locationInSelf)) allow=true"
    )
    return true
  }
}

// MARK: - Save Support

extension NewVideoView {
  /// Saving downloads at user priority; automatic downloads pass `.visible`.
  func ensureVideoAvailable(
    priority: NativeDownloadPriority = .userInitiated,
    completion: @escaping (Result<URL, Error>) -> Void
  ) {
    if let local = videoLocalUrl(), FileManager.default.fileExists(atPath: local.path) {
      completion(.success(local))
      return
    }

    guard let videoInfo = fullMessage.videoInfo else {
      let error = NSError(domain: "NewVideoView", code: -2, userInfo: [NSLocalizedDescriptionKey: "Missing video info"])
      completion(.failure(error))
      return
    }
    guard videoInfo.video.cdnUrl != nil else {
      let error = NSError(
        domain: "NewVideoView",
        code: -1,
        userInfo: [NSLocalizedDescriptionKey: "Video not available"]
      )
      completion(.failure(error))
      return
    }

    isDownloading = true
    // Joins a download already running, which then goes on when the viewer that started it closes.
    FileDownloader.shared.downloadVideo(video: videoInfo, for: fullMessage.message, priority: priority) { [weak self] result in
      DispatchQueue.main.async { [weak self] in
        var result = result
        // The view may show another message by now; whoever asked for the file still gets it.
        if let self, fullMessage.videoInfo?.id == videoInfo.id {
          if case let .success(file) = result {
            resolvedVideoLocalPath = file.lastPathComponent
          } else if let local = videoLocalUrl(), FileManager.default.fileExists(atPath: local.path) {
            result = .success(local)
          }
          // One too large to play by itself can play now.
          if window != nil, hasLocalVideoFile() { InlineVideoPlayback.shared.register(self) }
          isDownloading = false
          clearDownloadProgressBinding(resetState: true)
          updateDurationLabel()
          updateOverlay()
        }
        completion(result)
      }
    }
    // After the start, which clears the failure a retry would otherwise read here.
    downloadProgressSnapshot = currentDownloadProgressSnapshot()
    updateDurationLabel()
    updateOverlay()
  }

  @objc func saveVideo() {
    guard fullMessage.videoInfo != nil else { return }
    guard let window else { return }

    let savePanel = NSSavePanel()
    savePanel.allowedContentTypes = [UTType.mpeg4Movie, UTType.movie].compactMap(\.self)
    let defaultName = fullMessage.file?.fileName ?? "video_\(fullMessage.videoInfo?.id ?? fullMessage.message.id).mp4"
    savePanel.nameFieldStringValue = defaultName
    savePanel.directoryURL = FileManager.default.urls(for: .downloadsDirectory, in: .userDomainMask).first

    savePanel.beginSheetModal(for: window) { [weak self] response in
      guard let self, response == .OK, let destinationURL = savePanel.url else { return }

      if let local = self.videoLocalUrl() {
        self.copyVideo(from: local, to: destinationURL)
        return
      }

      let alert = NSAlert()
      alert.messageText = String(localized: "Download video to save?")
      alert.informativeText = String(localized: "The video needs to download before it can be saved.")
      alert.addButton(withTitle: String(localized: "Download"))
      alert.addButton(withTitle: String(localized: "Cancel"))

      alert.beginSheetModal(for: window) { [weak self] modalResponse in
        guard let self else { return }
        guard modalResponse == .alertFirstButtonReturn else { return }

        self.ensureVideoAvailable { [weak self] result in
          guard let self else { return }
          switch result {
          case let .success(localUrl):
            self.copyVideo(from: localUrl, to: destinationURL)
          case let .failure(error):
            guard !FileDownloader.isCancellation(error) else { return }
            Log.shared.error("Failed to download video for saving", error: error)
            Task { @MainActor in
              ToastCenter.shared.showError(String(localized: "Failed to download video"))
            }
          }
        }
      }
    }
  }

  @objc func saveGIF() {
    guard canSaveAsGIF else { return }
    guard let window else { return }

    let savePanel = NSSavePanel()
    savePanel.allowedContentTypes = [UTType.gif]
    savePanel.nameFieldStringValue = defaultGIFFileName()
    savePanel.directoryURL = FileManager.default.urls(for: .downloadsDirectory, in: .userDomainMask).first

    savePanel.beginSheetModal(for: window) { [weak self] response in
      guard let self, response == .OK, let destinationURL = savePanel.url else { return }

      if let local = self.videoLocalUrl(), FileManager.default.fileExists(atPath: local.path) {
        self.exportGIF(from: local, to: destinationURL)
        return
      }

      let alert = NSAlert()
      alert.messageText = String(localized: "Download video to save as GIF?")
      alert.informativeText = String(localized: "The animated video needs to download before it can be converted.")
      alert.addButton(withTitle: String(localized: "Download"))
      alert.addButton(withTitle: String(localized: "Cancel"))

      alert.beginSheetModal(for: window) { [weak self] modalResponse in
        guard let self else { return }
        guard modalResponse == .alertFirstButtonReturn else { return }

        self.ensureVideoAvailable { [weak self] result in
          guard let self else { return }
          switch result {
          case let .success(localUrl):
            self.exportGIF(from: localUrl, to: destinationURL)
          case let .failure(error):
            guard !FileDownloader.isCancellation(error) else { return }
            Log.shared.error("Failed to download animated video for GIF export", error: error)
            Task { @MainActor in
              ToastCenter.shared.showError(String(localized: "Failed to download video"))
            }
          }
        }
      }
    }
  }

  private func copyVideo(from source: URL, to destinationURL: URL) {
    do {
      let fileManager = FileManager.default
      if fileManager.fileExists(atPath: destinationURL.path) {
        try fileManager.removeItem(at: destinationURL)
      }

      try FileManager.default.copyItem(at: source, to: destinationURL)
      Task { @MainActor in
        ToastCenter.shared.showSuccess(String(localized: "Video saved"))
      }
      NSWorkspace.shared.activateFileViewerSelecting([destinationURL])
    } catch {
      Log.shared.error("Failed to save video", error: error)
      Task { @MainActor in
        ToastCenter.shared.showError(String(localized: "Failed to save video"))
      }
    }
  }

  private func exportGIF(from source: URL, to destinationURL: URL) {
    Task {
      do {
        let exportedURL = try await FileCache.exportAnimatedVideoAsGIF(url: source)
        defer { try? FileManager.default.removeItem(at: exportedURL) }

        let fileManager = FileManager.default
        if fileManager.fileExists(atPath: destinationURL.path) {
          try fileManager.removeItem(at: destinationURL)
        }
        try fileManager.copyItem(at: exportedURL, to: destinationURL)

        await MainActor.run {
          ToastCenter.shared.showSuccess(String(localized: "GIF saved"))
          NSWorkspace.shared.activateFileViewerSelecting([destinationURL])
        }
      } catch {
        Log.shared.error("Failed to save GIF", error: error)
        await MainActor.run {
          ToastCenter.shared.showError(String(localized: "Failed to save GIF"))
        }
      }
    }
  }

  private func defaultGIFFileName() -> String {
    let fallbackName = "animated_\(fullMessage.videoInfo?.id ?? fullMessage.message.id)"
    let sourceName = fullMessage.file?.fileName ?? fallbackName
    let baseName = (sourceName as NSString).deletingPathExtension
    return "\(baseName.isEmpty ? fallbackName : baseName).gif"
  }
}
