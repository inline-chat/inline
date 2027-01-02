import AppKit
import InlineKit
import InlineMacUI
import struct InlineProtocol.Sticker
import InlineUI
import Logger
import Nuke
import NukeUI
import Quartz

/// A message's photo, or its sticker.
final class NewPhotoView: NSView {
  private static let imageFadeDuration: TimeInterval = 0.22

  private let imageView: NSView = {
    let view = NSView()
    view.wantsLayer = true

    // Set a clear background initially
    view.layer?.backgroundColor = NSColor.clear.cgColor

    return view
  }()

  private let imageLayer: CALayer = {
    let layer = CALayer()
    layer.contentsGravity = .resizeAspectFill // This gives us cover behavior
    return layer
  }()

  private var currentImage: NSImage?
  private var imageLoadGeneration = 0

  // Add a separate background view for more reliable background coloring
  private let backgroundView: BasicView = {
    let view = BasicView()
    view.wantsLayer = true
    view.layer?.masksToBounds = true
    view.backgroundColor = .gray.withAlphaComponent(0.05)
    return view
  }()

  private let tinyThumbnailBackgroundView: InlineTinyThumbnailBackgroundView = {
    let view = InlineTinyThumbnailBackgroundView()
    // It opts into constraints by default; here it is placed by frame (`layoutParts`).
    view.translatesAutoresizingMaskIntoConstraints = true
    return view
  }()

  private var fullMessage: FullMessage
  private let roundsAllCorners: Bool

  /// Plays a sticker from a pack. The message's photo is then only what older apps show.
  private var stickerView: StickerView?
  private var sticker: InlineProtocol.Sticker? { fullMessage.message.sticker }
  private var opensStickerPack: Bool { ExperimentalFeatureFlags.stickersEnabled && (sticker?.packID ?? 0) != 0 }

  init(_ fullMessage: FullMessage, scrollState: MessageListScrollState, roundsAllCorners: Bool = false) {
    self.fullMessage = fullMessage
    self.roundsAllCorners = roundsAllCorners
    isScrolling = scrollState.isScrolling
    if fullMessage.message.isSticker == true {
      backgroundView.backgroundColor = .clear
    }

    super.init(frame: .zero)
    updateCornerRadii()
    setupView()
  }

  @available(*, unavailable)
  required init?(coder: NSCoder) {
    fatalError("init(coder:) has not been implemented")
  }

  // Corner radius properties
  private let maskLayer = CAShapeLayer()
  var cornerRadiusReduction: CGFloat = 0 {
    didSet {
      updateCornerRadii()
      updateMasks()
    }
  }
  var topLeftRadius: CGFloat = Theme.messageBubbleCornerRadius - 1
  var topRightRadius: CGFloat = Theme.messageBubbleCornerRadius - 1
  var bottomLeftRadius: CGFloat = 0.0
  var bottomRightRadius: CGFloat = 0.0

  var haveAddedImageView = false

  private func setupView() {
    wantsLayer = true
    layerContentsRedrawPolicy = .onSetNeedsDisplay
    layer?.drawsAsynchronously = true
    layer?.shouldRasterize = true
    layer?.rasterizationScale = window?.backingScaleFactor ?? 2.0

    translatesAutoresizingMaskIntoConstraints = false

    // Placed by frame (`layoutParts`): full height, past the leading and trailing edges by the bubble bleed.
    addSubview(tinyThumbnailBackgroundView)
    addSubview(backgroundView)
    layoutParts()
    tinyThumbnailBackgroundView.onVisibilityChange = { [weak self] isVisible in
      guard let self, currentImage == nil else { return }
      backgroundView.isHidden = isVisible
    }

    updateTinyThumbnailBackground()
    updateSticker()
    // Waits for the message view to give it a frame (`setFrameSize`), which says which size to load.
    updateImage()
    setupMasks()
    setupDragSource()
    setupClickGesture()

    showLoadingView()
  }

  private func addImageView() {
    guard !haveAddedImageView else { return }
    haveAddedImageView = true
    addSubview(imageView)

    // Add the image layer to the image view
    imageView.layer?.addSublayer(imageLayer)
    layoutParts()
  }

  /// Set when this photo reaches the bubble's bottom edge: the image continues past the view's
  /// bounds into the tail, and everything else stays on the bubble's body.
  var bubbleBleed: MessageBubbleTailGeometry.MediaBleed? {
    didSet {
      guard bubbleBleed != oldValue else { return }
      // A rasterized layer would cut the image off at the view's bounds.
      layer?.shouldRasterize = bubbleBleed == nil && sticker == nil
      layoutParts()
      updateMasks()
    }
  }

  /// Set for a message's single photo, whose frame a caption or link preview can widen past the photo's aspect: the
  /// image is then fitted and centered over its blurred thumbnail (`MessageSizeCalculator.mediaContentRect`). Album
  /// tiles keep filling (cropping to) their frames.
  var fitsImageToFrame = false {
    didSet {
      guard fitsImageToFrame != oldValue else { return }
      layoutParts()
      updateImageLayerFrame()
    }
  }

  private var naturalImageSize: CGSize? {
    MessageSizeCalculator.naturalPhotoSize(fullMessage)
  }

  /// The image, its placeholder and the tiny thumbnail: full height, and past the leading and trailing edges by the
  /// bubble bleed (mirrored in right-to-left, as their leading and trailing constraints were). A fitted image
  /// (`fitsImageToFrame`) sits centered in the view.
  private func layoutParts() {
    let leadingBleed = bubbleBleed?.leadingBleed ?? 0
    let trailingBleed = bubbleBleed?.trailingBleed ?? 0
    let rightToLeft = userInterfaceLayoutDirection == .rightToLeft
    let left = rightToLeft ? trailingBleed : leadingBleed
    let right = rightToLeft ? leadingBleed : trailingBleed
    let frame = NSRect(x: -left, y: 0, width: bounds.width + left + right, height: bounds.height)
    let imageFrame = fittedImageRect() ?? frame
    for view in [tinyThumbnailBackgroundView, backgroundView] where view.frame != frame {
      view.frame = frame
    }
    if imageView.frame != imageFrame { imageView.frame = imageFrame }
    stickerView?.frame = bounds
  }

  /// Shows the message's sticker in place of a photo, or goes back to a photo when it no longer has one.
  private func updateSticker() {
    guard let sticker else {
      guard let stickerView else { return }
      stickerView.removeFromSuperview()
      self.stickerView = nil
      imageView.isHidden = false
      layer?.mask = maskLayer
      layer?.shouldRasterize = bubbleBleed == nil
      setAccessibilityElement(false)
      return
    }
    let view = stickerView ?? StickerView(frame: bounds)
    if stickerView == nil {
      stickerView = view
      addSubview(view)
      imageView.isHidden = true
      // It moves, and draws its own edges.
      layer?.mask = nil
      layer?.shouldRasterize = false
      setAccessibilityElement(true)
    }
    view.show(StickerAsset(sticker))
    setAccessibilityRole(opensStickerPack ? .button : .image)
    setAccessibilityLabel(sticker.spokenName)
  }

  /// The image's rect when it is fitted inside a wider frame, else nil (it fills the frame and its bleed).
  private func fittedImageRect() -> NSRect? {
    guard fitsImageToFrame else { return nil }
    let rect = MessageSizeCalculator.mediaContentRect(naturalSize: naturalImageSize, in: bounds)
    return rect == bounds ? nil : rect
  }

  // Call for updating image when the message is updated
  public func update(with fullMessage: FullMessage) {
    let prev = self.fullMessage
    self.fullMessage = fullMessage
    updateCornerRadii()
    updateMasks()
    updateTinyThumbnailBackground()
    updateSticker()

    // Same photo, and the frame still calls for the size (and file) last loaded. Compared with what was loaded, not
    // with the previous message: a view sized before it joined a window loaded at the main screen's scale, and the
    // download that finishes later reloads a message whose old and new snapshots agree on the size it now wants.
    if prev.photoInfo?.id == fullMessage.photoInfo?.id, !displayedSizeChanged() {
      Log.shared.debug("not reloading image view")
      return
    }

    // The same photo, downloaded while its placeholder was on screen: it fades in over it.
    updateImage(fadesIn: prev.photoInfo?.id == fullMessage.photoInfo?.id && currentImage == nil)
  }

  private func updateTinyThumbnailBackground() {
    tinyThumbnailBackgroundView.setPhoto(
      fullMessage.message.isSticker == true ? nil : fullMessage.photoInfo,
      renderNow: shouldLoadSync()
    )

    if currentImage == nil {
      backgroundView.isHidden = tinyThumbnailBackgroundView.isShowingThumbnail
    }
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

  private var wasLoadedWithPlaceholder = false
  private var isScrolling = false
  private func shouldLoadSync() -> Bool {
    !inLiveResize && !isScrolling
  }

  public func setIsScrolling(_ isScrolling: Bool) {
    self.isScrolling = isScrolling
  }

  /// Shows the photo the frame calls for. A local file is decoded before the frame is drawn when it can be
  /// (`ImageCacheManager`), so a chat opens with its photos in place; one that arrives on a later turn, or that
  /// `fadesIn` (it finished downloading under the placeholder), fades in over the blurred thumbnail.
  private func updateImage(fadesIn: Bool = false) {
    imageLoadGeneration += 1
    let generation = imageLoadGeneration
    guard sticker == nil else {
      shownSize = nil
      return
    }
    // Before the message view places it, the view would guess a size, load it, and load again at its real one.
    guard bounds.width > 0, bounds.height > 0 else {
      shownSize = nil
      return
    }
    shownSize = displayedPhotoInfo(fullMessage)?.displayPhotoSize()

    if let url = displayLocalUrl() {
      let targetSize = preferredImageTargetSize()
      let scale = backingScale
      var isLoading = true
      defer { isLoading = false }

      ImageCacheManager.shared.image(
        for: url,
        loadSync: shouldLoadSync(),
        targetSize: targetSize,
        scale: scale
      ) { [weak self] image in
        guard let self else { return }
        guard self.imageLoadGeneration == generation else { return }
        guard let image else {
          self.hideLoadingView()
          return
        }

        addImageView()

        // Called back before `image` returned: the photo is drawn in the same frame as the view.
        if (fadesIn || !isLoading), shouldFadeImageIn {
          animateImageTransition(to: image)
        } else {
          setImage(image)
          hideLoadingView()
        }
      }

    } else {
      // Outside a window the scale is a guess (the main screen's), and the size it picks may not be the one the
      // window needs: download once the view joins one (`viewDidMoveToWindow`).
      guard window != nil else {
        shownSize = nil
        showLoadingView()
        return
      }
      // If no URL, trigger download and show loading
      if let photoInfo = displayedPhotoInfo(fullMessage) {
        Task.detached { [weak self] in
          guard let self else { return }
          await FileCache.shared.download(photo: photoInfo, reloadMessageOnFinish: fullMessage.message)
        }
      }

      showLoadingView()
      return
    }
  }

  /// The size the image was last requested at, to notice when a new frame needs another one.
  private var shownSize: PhotoSize?
  /// The full photo fetched for QuickLook, until the message reload records it.
  private var downloadedFullURL: (photoId: Int64, url: URL)?

  /// The photo drawn at this view's size in pixels, so the bubble loads the smallest server size
  /// that fills it (or the sender's own file). The full photo stays for QuickLook, drag and save.
  private func displayedPhotoInfo(_ message: FullMessage) -> PhotoInfo? {
    guard let photoInfo = message.photoInfo else { return nil }
    let points = preferredImageTargetSize(for: message)
    guard points.width > 0, points.height > 0 else { return photoInfo }
    return photoInfo.displayed(in: PhotoPixelBox(points: points, scale: backingScale))
  }

  private var backingScale: CGFloat {
    window?.backingScaleFactor ?? NSScreen.main?.backingScaleFactor ?? 2
  }

  private func preferredImageTargetSize() -> CGSize {
    preferredImageTargetSize(for: fullMessage)
  }

  private func preferredImageTargetSize(for message: FullMessage) -> CGSize {
    if bounds.width > 0, bounds.height > 0 {
      return fittedImageRect()?.size ?? bounds.size
    }

    guard let photoSize = message.photoInfo?.bestPhotoSize(),
          let width = photoSize.width,
          let height = photoSize.height
    else {
      return CGSize(width: 320, height: 320)
    }

    return MessageSizeCalculator.shared.calculatePhotoSize(
      width: CGFloat(width),
      height: CGFloat(height),
      parentAvailableWidth: 320,
      hasCaption: message.message.text?.isEmpty == false
    )
  }

  private var shouldFadeImageIn: Bool {
    currentImage == nil && !tinyThumbnailBackgroundView.isHidden
  }

  private func setImage(_ image: NSImage) {
    currentImage = image
    imageLayer.contents = image
    updateImageLayerFrame()
  }

  private func animateImageTransition(to image: NSImage) {
    // With animation
    imageView.alphaValue = 0.0
    setImage(image)

    // Perform layout before animation
    needsLayout = true
    layoutSubtreeIfNeeded()

    DispatchQueue.main.async {
      NSAnimationContext.runAnimationGroup { context in
        context.duration = Self.imageFadeDuration
        context.allowsImplicitAnimation = true
        context.timingFunction = CAMediaTimingFunction(name: .easeOut)
        self.imageView.animator().alphaValue = 1.0
      } completionHandler: {
        self.hideLoadingView()
      }
    }
  }

  private func updateImageLayerFrame() {
    CATransaction.begin()
    CATransaction.setDisableActions(true)
    imageLayer.frame = imageView.bounds
    CATransaction.commit()
  }

  private func updateLayerScaling() {
    let scaleFactor = window?.backingScaleFactor ?? 2.0
    imageLayer.contentsScale = scaleFactor
    layer?.rasterizationScale = scaleFactor
  }

  override func isAccessibilitySelectorAllowed(_ selector: Selector) -> Bool {
    if sticker != nil, !opensStickerPack, selector == #selector(accessibilityPerformPress) { return false }
    return super.isAccessibilitySelectorAllowed(selector)
  }

  override func accessibilityPerformPress() -> Bool {
    guard opensStickerPack else { return super.accessibilityPerformPress() }
    handleClickAction()
    return true
  }

  private func showLoadingView() {
    wasLoadedWithPlaceholder = true
    backgroundView.isHidden = sticker != nil || !shouldShowFlatPlaceholder()
  }

  private func hideLoadingView() {
    backgroundView.isHidden = true
  }

  private func shouldShowFlatPlaceholder() -> Bool {
    !tinyThumbnailBackgroundView.isShowingThumbnail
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
    // A larger frame (an album tile, a wider window) may need a larger size.
    if displayedSizeChanged() { updateImage() }
  }

  override func viewDidMoveToWindow() {
    super.viewDidMoveToWindow()
    guard window != nil else { return }
    updateLayerScaling()
    // Sized before it joined the window, it chose at the main screen's scale.
    if displayedSizeChanged() { updateImage() }
  }

  override func viewDidChangeBackingProperties() {
    super.viewDidChangeBackingProperties()
    updateLayerScaling()
    // Moved between a 1x and a 2x display: the size that fills the frame changed.
    if displayedSizeChanged() { updateImage() }
  }

  /// Whether the frame now calls for another size, or another file of it, than `updateImage` last loaded. A new
  /// link matters only while the file is still to download, so a failed download retries with it.
  private func displayedSizeChanged() -> Bool {
    guard sticker == nil else { return false }
    let wanted = displayedPhotoInfo(fullMessage)?.displayPhotoSize()
    guard wanted?.photoId == shownSize?.photoId, wanted?.type == shownSize?.type,
          wanted?.localPath == shownSize?.localPath
    else { return true }
    return wanted?.localPath == nil && wanted?.cdnUrl != shownSize?.cdnUrl
  }

  // Update the mask path based on current bounds
  private func updateMasks() {
    // Only update if we have valid dimensions
    if bounds.width > 0, bounds.height > 0 {
      maskLayer.frame = bounds
      maskLayer.path = bubbleBleed?.maskPath(in: bounds, isYUp: true) ?? createRoundedRectPath(for: bounds)
      // Grows past the bubble underneath by half a point, so its color can't fringe the edge.
      maskLayer.strokeColor = bubbleBleed == nil ? nil : NSColor.black.cgColor
      maskLayer.lineWidth = bubbleBleed == nil ? 0 : 1
    }
  }

  private func setupMasks() {
    wantsLayer = true
    maskLayer.fillColor = NSColor.black.cgColor
    layer?.mask = sticker == nil ? maskLayer : nil

    // Initial update of mask paths
    updateMasks()
  }

  private func createRoundedRectPath(for rect: CGRect) -> CGPath {
    let path = CGMutablePath()
    let width = rect.width
    let height = rect.height

    // Skip if dimensions are zero
    if width <= 0 || height <= 0 {
      return path
    }

    // In Cocoa/AppKit, (0,0) is at the BOTTOM-LEFT
    // So we need to adjust our mental model:
    // - "Top" corners are at y = height
    // - "Bottom" corners are at y = 0

    // Start at the bottom-left corner
    path.move(to: CGPoint(x: bottomLeftRadius, y: 0))

    // Bottom edge to bottom-right corner
    path.addLine(to: CGPoint(x: width - bottomRightRadius, y: 0))

    // Bottom-right corner arc
    path.addArc(
      center: CGPoint(x: width - bottomRightRadius, y: bottomRightRadius),
      radius: bottomRightRadius,
      startAngle: CGFloat(3 * Double.pi / 2),
      endAngle: 0,
      clockwise: false
    )

    // Right edge to top-right corner
    path.addLine(to: CGPoint(x: width, y: height - topRightRadius))

    // Top-right corner arc
    path.addArc(
      center: CGPoint(x: width - topRightRadius, y: height - topRightRadius),
      radius: topRightRadius,
      startAngle: 0,
      endAngle: CGFloat(Double.pi / 2),
      clockwise: false
    )

    // Top edge to top-left corner
    path.addLine(to: CGPoint(x: topLeftRadius, y: height))

    // Top-left corner arc
    path.addArc(
      center: CGPoint(x: topLeftRadius, y: height - topLeftRadius),
      radius: topLeftRadius,
      startAngle: CGFloat(Double.pi / 2),
      endAngle: CGFloat(Double.pi),
      clockwise: false
    )

    // Left edge back to start
    path.addLine(to: CGPoint(x: 0, y: bottomLeftRadius))

    // Bottom-left corner arc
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

  private func setupDragSource() {
    let dragGesture = NSPanGestureRecognizer(target: self, action: #selector(handleDragGesture(_:)))
    addGestureRecognizer(dragGesture)
    MessageGestureTrace.debug("NewPhotoView.setupDragSource added=pan")

    // ...
    unregisterDraggedTypes()
  }

  override func hitTest(_ point: NSPoint) -> NSView? {
    // Check if we're in a drag operation
    if let currentEvent = NSApplication.shared.currentEvent {
      // Pass through for drag events that aren't our own drag gesture
      if currentEvent.type == .leftMouseDragged,
         dragStartPoint == nil
      {
        MessageGestureTrace.trace(
          "NewPhotoView.hitTest point=\(MessageGestureTrace.point(point)) result=nil reason=externalDrag"
        )
        return nil
      }
    }
    let hit = super.hitTest(point)
    MessageGestureTrace.trace(
      "NewPhotoView.hitTest point=\(MessageGestureTrace.point(point)) result=\(String(describing: hit.map { type(of: $0) }))"
    )
    return hit
  }

  /// The local file of the size this bubble shows.
  private func displayLocalUrl() -> URL? {
    guard let localPath = displayedPhotoInfo(fullMessage)?.displayPhotoSize()?.localPath else { return nil }
    return FileCache.getUrl(for: .photos, localPath: localPath)
  }

  /// The full photo's local file, for QuickLook, drag and save.
  private func imageLocalUrl() -> URL? {
    guard let photoSize = fullMessage.photoInfo?.bestPhotoSize() else { return nil }

    if let localPath = photoSize.localPath {
      let url = FileCache.getUrl(for: .photos, localPath: localPath)
      return url
    }

    return nil
  }

  private func imageCdnUrl() -> URL? {
    guard let photoSize = fullMessage.photoInfo?.bestPhotoSize(),
          let cdnUrl = photoSize.cdnUrl else { return nil }

    return URL(string: cdnUrl)
  }

  // MARK: - Drag Source

  private var dragStartPoint: NSPoint?
  private let dragThreshold: CGFloat = 10.0

  @objc private func handleDragGesture(_ gesture: NSPanGestureRecognizer) {
    // Only the full photo leaves the app; a drag waits until it is downloaded.
    guard sticker == nil, let url = imageLocalUrl() else {
      MessageGestureTrace.debug("NewPhotoView.handleDragGesture state=\(gesture.state.rawValue) result=noLocalURL")
      return
    }
    MessageGestureTrace.trace(
      "NewPhotoView.handleDragGesture state=\(gesture.state.rawValue) point=\(MessageGestureTrace.point(gesture.location(in: self))) url=\(MessageGestureTrace.url(url))"
    )

    switch gesture.state {
      case .began:
        dragStartPoint = gesture.location(in: self)
        MessageGestureTrace.debug("NewPhotoView.handleDragGesture action=begin")

      case .changed:
        guard let startPoint = dragStartPoint else { return }
        let currentPoint = gesture.location(in: self)
        let distance = hypot(currentPoint.x - startPoint.x, currentPoint.y - startPoint.y)

        // Only start dragging if we've moved beyond the threshold
        if distance >= dragThreshold {
          dragStartPoint = nil // Reset to prevent multiple drag sessions
          MessageGestureTrace.debug("NewPhotoView.handleDragGesture action=beginDragging distance=\(String(format: "%.1f", distance))")

          let draggingItem = NSDraggingItem(pasteboardWriter: url as NSURL)
          draggingItem.setDraggingFrame(bounds, contents: currentImage)

          beginDraggingSession(
            with: [draggingItem],
            event: NSApp.currentEvent ?? NSEvent(),
            source: self
          )
        }

      case .ended, .cancelled:
        if dragStartPoint != nil {
          // finished half-way, open preview
          MessageGestureTrace.debug("NewPhotoView.handleDragGesture action=openPreviewOnEnd")
          handleClickAction()
        }
        dragStartPoint = nil

      default:
        break
    }
  }

  // MARK: - QuickLook

  private var sourceFrame: NSRect?

  private var quickLookPanel: QLPreviewPanel? {
    QLPreviewPanel.shared()
  }

  private func setupClickGesture() {
    let clickGesture = NSClickGestureRecognizer(target: self, action: #selector(handleClick(_:)))
    addGestureRecognizer(clickGesture)
    MessageGestureTrace.debug("NewPhotoView.setupClickGesture added=click")
  }

  // In your PhotoView class
  override var acceptsFirstResponder: Bool {
    true
  }

  override func becomeFirstResponder() -> Bool {
    let became = super.becomeFirstResponder()
    if became {
      QLPreviewPanel.shared()?.updateController()
    }
    return became
  }

  private func handleClickAction() {
    if let sticker {
      if opensStickerPack { StickerSheetPresenter.present(.packID(sticker.packID), from: fullMessage, over: window) }
      return
    }
    guard let panel = QLPreviewPanel.shared() else { return }

    // A click on the photo Quick Look shows closes it; from anything else, Quick Look moves here.
    if panel.isShowing(self) {
      MessageGestureTrace.debug("NewPhotoView.handleClickAction action=closeQuickLook")
      panel.orderOut(nil)
    } else {
      MessageGestureTrace.debug("NewPhotoView.handleClickAction action=openQuickLook")
      panel.show(self)
      fetchFullPhotoForPreview()
    }
  }

  @objc private func handleClick(_ gesture: NSClickGestureRecognizer) {
    MessageGestureTrace.debug(
      "NewPhotoView.handleClick state=\(gesture.state.rawValue) point=\(MessageGestureTrace.point(gesture.location(in: self)))"
    )
    handleClickAction()
  }
}

// MARK: - QLPreviewPanel

extension NewPhotoView {
  /// QuickLook opens on the size the bubble shows and swaps in the full photo once it arrives.
  private func fetchFullPhotoForPreview() {
    guard imageLocalUrl() == nil, let photoInfo = fullMessage.photoInfo, photoInfo.downloadSourceKey() != nil
    else { return }
    let message = fullMessage.message
    let photoId = photoInfo.photo.photoId
    Task { @MainActor [weak self] in
      guard let fullURL = await FileCache.shared.downloadAndWait(photo: photoInfo, reloadMessageOnFinish: message),
            let self, self.fullMessage.photoInfo?.photo.photoId == photoId
      else { return }
      // The message reload that records the file may land later; preview this file now.
      self.downloadedFullURL = (photoId, fullURL)
      guard let panel = QLPreviewPanel.shared(), panel.isShowing(self) else { return }
      panel.reloadData()
    }
  }

  // Required for proper panel management
  override func acceptsPreviewPanelControl(_ panel: QLPreviewPanel!) -> Bool {
    true
  }

  override func beginPreviewPanelControl(_ panel: QLPreviewPanel!) {
    panel.begin(self)
  }

  override func endPreviewPanelControl(_ panel: QLPreviewPanel!) {
    panel.end(self)
  }
}

extension NewPhotoView: QuickLookSource {
  var quickLookItemID: AnyHashable {
    fullMessage.photoInfo?.id
  }

  func makeQuickLookOverlay() -> NSView? {
    let message = fullMessage.message
    guard message.canReply, message.isSticker != true else { return nil }
    return QuickLookMessageActionsView(message: { message }, window: window)
  }
}

// MARK: - QLPreviewPanelDataSource

extension NewPhotoView: QLPreviewPanelDataSource {
  func numberOfPreviewItems(in panel: QLPreviewPanel!) -> Int {
    1
  }

  func previewPanel(_ panel: QLPreviewPanel!, previewItemAt index: Int) -> QLPreviewItem! {
    self
  }
}

// MARK: - QLPreviewPanelDelegate

extension NewPhotoView: QLPreviewPanelDelegate {
  func previewPanel(_ panel: QLPreviewPanel!, sourceFrameOnScreenFor item: QLPreviewItem!) -> NSRect {
    window?.convertToScreen(convert(bounds, to: nil)) ?? .zero
  }

  // Doesn't work.
  func previewPanel(_ panel: QLPreviewPanel!, handle event: NSEvent!) -> Bool {
    if event.type == .keyDown {
      switch event.keyCode {
        case 53: // Escape key
          panel.close()
          return true
        default:
          break
      }
    }
    return false
  }

  func previewPanel(
    _ panel: QLPreviewPanel!,
    transitionImageFor item: QLPreviewItem!,
    contentRect: UnsafeMutablePointer<NSRect>!
  ) -> Any! {
    currentImage
  }
}

// MARK: - QLPreviewItem

extension NewPhotoView: QLPreviewItem {
  var previewItemURL: URL! {
    imageLocalUrl() ?? fetchedFullURL() ?? displayLocalUrl() ?? imageCdnUrl()
  }

  private func fetchedFullURL() -> URL? {
    guard let downloadedFullURL, downloadedFullURL.photoId == fullMessage.photoInfo?.photo.photoId else { return nil }
    return downloadedFullURL.url
  }

  var previewItemTitle: String! {
    "Image Preview"
  }
}

// MARK: - NSDraggingSource

extension NewPhotoView: NSDraggingSource {
  func draggingSession(
    _ session: NSDraggingSession,
    sourceOperationMaskFor context: NSDraggingContext
  ) -> NSDragOperation {
    context == .outsideApplication ? .copy : []
  }

  func draggingSession(_ session: NSDraggingSession, willBeginAt screenPoint: NSPoint) {
    alphaValue = 1.0
  }

  func draggingSession(_ session: NSDraggingSession, endedAt screenPoint: NSPoint, operation: NSDragOperation) {
    alphaValue = 1.0
  }
}

// MARK: - External Interface

extension NewPhotoView {
  @objc func copyImage() {
    guard sticker != nil else { return copyToPasteboard(currentImage) }
    Task { @MainActor in
      copyToPasteboard(await FileCache.shared.stickerStill(of: fullMessage).flatMap { NSImage(contentsOf: $0) })
    }
  }

  private func copyToPasteboard(_ image: NSImage?) {
    guard
      let image,
      let tiff = image.tiffRepresentation,
      let bitmap = NSBitmapImageRep(data: tiff),
      let png = bitmap.representation(using: .png, properties: [:])
    else {
      Task { @MainActor in
        ToastCenter.shared.showError(String(localized: "Failed to copy image"))
      }
      return
    }

    let jpeg = bitmap.representation(using: .jpeg, properties: [.compressionFactor: 1.0])

    // Write a temp file so apps that expect a file paste/drop can consume it.
    let tempURL = FileManager.default.temporaryDirectory
      .appendingPathComponent("inline-image-\(UUID().uuidString)")
      .appendingPathExtension("png")

    do {
      try png.write(to: tempURL)
    } catch {
      Log.shared.error("Failed to write temp image for pasteboard: \(error)")
      Task { @MainActor in
        ToastCenter.shared.showError(String(localized: "Failed to copy image"))
      }
      return
    }

    let item = NSPasteboardItem()
    item.setData(tiff, forType: .tiff)
    item.setData(png, forType: .png)
    item.setData(png, forType: NSPasteboard.PasteboardType("public.image"))
    if let jpeg {
      item.setData(jpeg, forType: NSPasteboard.PasteboardType("public.jpeg"))
    }
    item.setString(tempURL.absoluteString, forType: .fileURL)

    let pasteboard = NSPasteboard.general
    pasteboard.clearContents()
    pasteboard.writeObjects([item])

    Task { @MainActor in
      ToastCenter.shared.showSuccess(String(localized: "Copied image"))
    }
  }

  @objc func saveImage() {
    guard currentImage != nil || sticker != nil else {
      Task { @MainActor in
        ToastCenter.shared.showError(String(localized: "Failed to save image"))
      }
      return
    }
    let savePanel = NSSavePanel()
    savePanel.allowedContentTypes = [.png, .jpeg]
    // Prefer original filename, otherwise generate a unique one to avoid overwriting.
    if let originalName = fullMessage.file?.fileName, !originalName.isEmpty {
      savePanel.nameFieldStringValue = originalName
    } else {
      let ext: String = {
        if let localExt = imageLocalUrl()?.pathExtension, !localExt.isEmpty {
          return localExt
        }
        return "png"
      }()
      savePanel.nameFieldStringValue = "inline-\(UUID().uuidString.prefix(8)).\(ext)"
    }
    savePanel.begin { response in
      guard response == .OK, let url = savePanel.url else { return }

      Task { @MainActor in
        // The bubble may hold only a smaller size: save the full photo, fetching it first.
        var localUrl = self.sticker == nil ? self.imageLocalUrl() : await FileCache.shared.stickerStill(of: self.fullMessage)
        if localUrl == nil, self.sticker == nil, let photoInfo = self.fullMessage.photoInfo {
          localUrl = await FileCache.shared.downloadAndWait(photo: photoInfo, reloadMessageOnFinish: self.fullMessage.message)
        }
        guard let localUrl else {
          ToastCenter.shared.showError(String(localized: "Image isn’t downloaded yet"))
          return
        }
        self.copySavedImage(from: localUrl, to: url)
      }
    }
  }

  private func copySavedImage(from localUrl: URL, to url: URL) {
      do {
        let fileManager = FileManager.default
        if fileManager.fileExists(atPath: url.path) {
          try fileManager.removeItem(at: url)
        }
        try fileManager.copyItem(at: localUrl, to: url)
        Task { @MainActor in
          ToastCenter.shared.showSuccess(String(localized: "Image saved"), actionTitle: String(localized: "Show")) {
            NSWorkspace.shared.activateFileViewerSelecting([url])
          }
        }
      } catch {
        Log.shared.error("Failed to save image: \(error)")
        Task { @MainActor in
          ToastCenter.shared.showError(String(localized: "Failed to save image"))
        }
      }
  }
}
