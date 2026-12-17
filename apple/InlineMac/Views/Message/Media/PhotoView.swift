
import AppKit
import InlineKit
import Logger
import Nuke
import NukeUI
import Quartz

final class PhotoView: NSView {
  private let imageView: NSImageView = {
    let view = NSImageView()
    view.imageScaling = .scaleProportionallyUpOrDown
    view.translatesAutoresizingMaskIntoConstraints = false

    // Disable the built-in drag behavior so chat view's drop handler works
    view.unregisterDraggedTypes()
    view.isEditable = false // Prevents drag-to-change-image behavior

    return view
  }()

  private var fullMessage: FullMessage

  init(_ fullMessage: FullMessage) {
    self.fullMessage = fullMessage
    super.init(frame: .zero)
    setupView()
  }

  @available(*, unavailable)
  required init?(coder: NSCoder) {
    fatalError("init(coder:) has not been implemented")
  }

  // Corner radius properties
  private let maskLayer = CAShapeLayer()
  let topLeftRadius: CGFloat = 8.0
  let topRightRadius: CGFloat = 8.0
  let bottomLeftRadius: CGFloat = 8.0
  let bottomRightRadius: CGFloat = 8.0

  private func setupView() {
    setupImage()

    setupMask()
    setupDragSource()
    setupClickGesture()
  }

  private var imageConstraints: [NSLayoutConstraint] = []

  private func setupImage() {
    addSubview(imageView)
    imageConstraints = [
      imageView.leadingAnchor.constraint(equalTo: leadingAnchor),
      imageView.trailingAnchor.constraint(equalTo: trailingAnchor),
      imageView.topAnchor.constraint(equalTo: topAnchor),
      imageView.bottomAnchor.constraint(equalTo: bottomAnchor),
    ]
    NSLayoutConstraint.activate(imageConstraints)

    updateImage()
  }

  // Call for updating image when the message is updated
  public func update(with fullMessage: FullMessage) {
    let prev = self.fullMessage
    self.fullMessage = fullMessage

    let wasLocal = prev.file?.localPath != nil
    let isLocal = fullMessage.file?.localPath != nil

    // Only reload if file id or image source has changed
    if wasLocal == isLocal,
       // and same file
       prev.file?.id == fullMessage.file?.id
    {
      Log.shared.debug("not reloading image view")
      return
    }

    updateImage()
  }

  private func updateImage() {
    guard let (isLocal, url) = imageUrl() else { return }

    if isLocal {
      guard let image = NSImage(contentsOf: url) else {
        return
      }
      imageView.image = image
    } else {
      // remote
      let request = ImageRequest(url: url)
      if let image = ImagePipeline.shared.cache.cachedImage(for: request) {
        // if image.isPreview
        imageView.image = image.image
      }

      Task { @MainActor in
        if let image = try? await ImagePipeline.shared.image(for: request) {
          imageView.image = image

          if var file = fullMessage.file {
            // Save to local cache
            let pathString = image.save(file: file)
            file.localPath = pathString
            try? await AppDatabase.shared.dbWriter.write { db in
              try file.save(db)
            }
            // reload message view to show local image
            triggerMessageReload()
          }
        }
      }
    }
  }

  private func triggerMessageReload() {
    Task { @MainActor in
      await MessagesPublisher.shared
        .messageUpdated(message: fullMessage.message, peer: fullMessage.message.peerId, animated: true)
    }
  }

  override func layout() {
    super.layout()
    updateMask()
  }

  private func setupMask() {
    maskLayer.fillColor = NSColor.black.cgColor
    wantsLayer = true
    layer?.mask = maskLayer
  }

  private func updateMask() {
    let path = CGMutablePath()
    let width = bounds.width
    let height = bounds.height

    // Top-left corner
    path.move(to: CGPoint(x: topLeftRadius, y: 0))
    path.addArc(
      center: CGPoint(x: topLeftRadius, y: topLeftRadius),
      radius: topLeftRadius,
      startAngle: .pi * 3 / 2,
      endAngle: .pi,
      clockwise: true
    )

    // Left edge
    path.addLine(to: CGPoint(x: 0, y: height - bottomLeftRadius))

    // Bottom-left corner
    path.addArc(
      center: CGPoint(x: bottomLeftRadius, y: height - bottomLeftRadius),
      radius: bottomLeftRadius,
      startAngle: .pi,
      endAngle: .pi / 2,
      clockwise: true
    )

    // Bottom edge
    path.addLine(to: CGPoint(x: width - bottomRightRadius, y: height))

    // Bottom-right corner
    path.addArc(
      center: CGPoint(x: width - bottomRightRadius, y: height - bottomRightRadius),
      radius: bottomRightRadius,
      startAngle: .pi / 2,
      endAngle: 0,
      clockwise: true
    )

    // Right edge
    path.addLine(to: CGPoint(x: width, y: topRightRadius))

    // Top-right corner
    path.addArc(
      center: CGPoint(x: width - topRightRadius, y: topRightRadius),
      radius: topRightRadius,
      startAngle: 0,
      endAngle: .pi * 3 / 2,
      clockwise: true
    )

    path.closeSubpath()
    maskLayer.path = path
  }

  private func setupDragSource() {
    let dragGesture = NSPanGestureRecognizer(target: self, action: #selector(handleDragGesture(_:)))
    addGestureRecognizer(dragGesture)
    MessageGestureTrace.debug("PhotoView.setupDragSource added=pan")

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
          "PhotoView.hitTest point=\(MessageGestureTrace.point(point)) result=nil reason=externalDrag"
        )
        return nil
      }
    }
    let hit = super.hitTest(point)
    MessageGestureTrace.trace(
      "PhotoView.hitTest point=\(MessageGestureTrace.point(point)) result=\(String(describing: hit.map { type(of: $0) }))"
    )
    return hit
  }

  private func imageUrl() -> (isLocal: Bool, url: URL)? {
    guard let file = fullMessage.file else { return nil }

    // prioritise local
    if let localFile = file.getLocalURL() {
      return (isLocal: true, url: localFile)
    } else if let tempUrl = file.temporaryUrl,
              let url = URL(string: tempUrl)
    {
      return (isLocal: false, url: url)
    } else {
      return nil
    }
  }

  // MARK: - Drag Source

  private var dragStartPoint: NSPoint?
  private let dragThreshold: CGFloat = 10.0

  @objc private func handleDragGesture(_ gesture: NSPanGestureRecognizer) {
    guard let (_, url) = imageUrl() else {
      MessageGestureTrace.debug("PhotoView.handleDragGesture state=\(gesture.state.rawValue) result=noURL")
      return
    }
    MessageGestureTrace.trace(
      "PhotoView.handleDragGesture state=\(gesture.state.rawValue) point=\(MessageGestureTrace.point(gesture.location(in: self))) url=\(MessageGestureTrace.url(url))"
    )

    switch gesture.state {
      case .began:
        dragStartPoint = gesture.location(in: self)
        MessageGestureTrace.debug("PhotoView.handleDragGesture action=begin")

      case .changed:
        guard let startPoint = dragStartPoint else { return }
        let currentPoint = gesture.location(in: self)
        let distance = hypot(currentPoint.x - startPoint.x, currentPoint.y - startPoint.y)

        // Only start dragging if we've moved beyond the threshold
        if distance >= dragThreshold {
          dragStartPoint = nil // Reset to prevent multiple drag sessions
          MessageGestureTrace.debug("PhotoView.handleDragGesture action=beginDragging distance=\(String(format: "%.1f", distance))")

          let draggingItem = NSDraggingItem(pasteboardWriter: url as NSURL)
          draggingItem.setDraggingFrame(bounds, contents: imageView.image)

          beginDraggingSession(
            with: [draggingItem],
            event: NSApp.currentEvent ?? NSEvent(),
            source: self
          )
        }

      case .ended, .cancelled:
        if dragStartPoint != nil {
          // finished half-way, open preview
          MessageGestureTrace.debug("PhotoView.handleDragGesture action=openPreviewOnEnd")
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
    MessageGestureTrace.debug("PhotoView.setupClickGesture added=click")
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
    guard let panel = QLPreviewPanel.shared() else { return }

    if panel.isVisible {
      MessageGestureTrace.debug("PhotoView.handleClickAction action=closeQuickLook")
      panel.orderOut(nil)
    } else {
      // Update the responder chain
      MessageGestureTrace.debug("PhotoView.handleClickAction action=openQuickLook")
      window?.makeFirstResponder(self)
      panel.updateController()
      panel.makeKeyAndOrderFront(nil)
    }
  }

  @objc private func handleClick(_ gesture: NSClickGestureRecognizer) {
    MessageGestureTrace.debug(
      "PhotoView.handleClick state=\(gesture.state.rawValue) point=\(MessageGestureTrace.point(gesture.location(in: self)))"
    )
    handleClickAction()
  }
}

// MARK: - QLPreviewPanel

extension PhotoView {
  // Required for proper panel management
  override func acceptsPreviewPanelControl(_ panel: QLPreviewPanel!) -> Bool {
    true
  }

  override func beginPreviewPanelControl(_ panel: QLPreviewPanel!) {
    panel.dataSource = self
    panel.delegate = self
    panel.reloadData()
  }

  override func endPreviewPanelControl(_ panel: QLPreviewPanel!) {
    panel.dataSource = nil
    panel.delegate = nil
  }
}

// MARK: - QLPreviewPanelDataSource

extension PhotoView: QLPreviewPanelDataSource {
  func numberOfPreviewItems(in panel: QLPreviewPanel!) -> Int {
    1
  }

  func previewPanel(_ panel: QLPreviewPanel!, previewItemAt index: Int) -> QLPreviewItem! {
    self
  }
}

// MARK: - QLPreviewPanelDelegate

extension PhotoView: QLPreviewPanelDelegate {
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
    imageView.image
  }
}

// MARK: - QLPreviewItem

extension PhotoView: QLPreviewItem {
  var previewItemURL: URL! {
    imageUrl()?.1
  }

  var previewItemTitle: String! {
    "Image Preview"
  }
}

// MARK: - NSDraggingSource

extension PhotoView: NSDraggingSource {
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

extension PhotoView {
  @objc func copyImage() {
    guard let image = imageView.image else {
      Task { @MainActor in
        ToastCenter.shared.showError(String(localized: "Failed to copy image"))
      }
      return
    }
    let pasteboard = NSPasteboard.general
    pasteboard.clearContents()
    pasteboard.writeObjects([image])
    Task { @MainActor in
      ToastCenter.shared.showSuccess(String(localized: "Copied image"))
    }
  }

  @objc func saveImage() {
    guard imageView.image != nil else {
      Task { @MainActor in
        ToastCenter.shared.showError(String(localized: "Failed to save image"))
      }
      return
    }
    let savePanel = NSSavePanel()
    savePanel.allowedContentTypes = [.png, .jpeg]
    savePanel.nameFieldStringValue = fullMessage.file?.fileName ?? "image"
    savePanel.begin { response in
      guard response == .OK, let url = savePanel.url else { return }

      // copy it from local url
      guard let (isLocal, localUrl) = self.imageUrl() else {
        Task { @MainActor in
          ToastCenter.shared.showError(String(localized: "Image isn’t available"))
        }
        return
      }
      guard isLocal else {
        Task { @MainActor in
          ToastCenter.shared.showError(String(localized: "Image isn’t downloaded yet"))
        }
        return
      }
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
}
