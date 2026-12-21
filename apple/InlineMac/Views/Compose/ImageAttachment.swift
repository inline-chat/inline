import AppKit
import InlineMacUI
import Quartz

class ImageAttachmentView: NSView, QLPreviewItem {
  private let imageView: NSImageView
  private let closeButton: NSButton
  private let closeButtonBackground: NSVisualEffectView
  private var onRemove: (() -> Void)?
  
  private let height: CGFloat
  private let maxWidth: CGFloat
  private let minWidth: CGFloat
  private var width: CGFloat = 80
  private let closeButtonSize: CGFloat = 20
  private var hoverTrackingArea: NSTrackingArea?
  /// Send as Original, offered once the photo is ready.
  let originalOption = SendAsOriginalOption()

  init(
    image: NSImage,
    onRemove: @escaping () -> Void,
    height: CGFloat = 80,
    maxWidth: CGFloat = 180,
    minWidth: CGFloat = 60
  ) {
    self.onRemove = onRemove
    self.height = height
    self.maxWidth = maxWidth
    self.minWidth = minWidth

    // Initialize imageView
    imageView = NSImageView(frame: .zero)
    imageView.image = image
    imageView.imageScaling = .scaleProportionallyUpOrDown
    imageView.translatesAutoresizingMaskIntoConstraints = false
    
    // calc width
    let aspectRatio = image.size.width / max(image.size.height, 1)
    let calculatedWidth = height * aspectRatio
    width = min(max(calculatedWidth, minWidth), maxWidth)

    // Initialize close button
    closeButtonBackground = NSVisualEffectView(frame: .zero)
    closeButtonBackground.translatesAutoresizingMaskIntoConstraints = false

    closeButton = NSButton(frame: .zero)
    closeButton.translatesAutoresizingMaskIntoConstraints = false

    super.init(frame: .zero)

    configureCloseButtonBackground(closeButtonBackground)
    configureCloseButton(closeButton)
    setupView()
    setupContextMenu()
  }

  @available(*, unavailable)
  required init?(coder: NSCoder) {
    fatalError("init(coder:) has not been implemented")
  }

  private func setupView() {
    wantsLayer = true
    layer?.cornerRadius = 8
    layer?.masksToBounds = true

    // Make the view focusable
    focusRingType = .exterior

    addSubview(imageView)
    addSubview(closeButtonBackground)
    closeButtonBackground.addSubview(closeButton)

    NSLayoutConstraint.activate([
      // ImageView constraints
      imageView.leadingAnchor.constraint(equalTo: leadingAnchor),
      imageView.trailingAnchor.constraint(equalTo: trailingAnchor),
      imageView.topAnchor.constraint(equalTo: topAnchor),
      imageView.bottomAnchor.constraint(equalTo: bottomAnchor),

      // Close button background constraints
      closeButtonBackground.topAnchor.constraint(equalTo: topAnchor, constant: 4),
      closeButtonBackground.trailingAnchor.constraint(equalTo: trailingAnchor, constant: -4),
      closeButtonBackground.widthAnchor.constraint(equalToConstant: closeButtonSize),
      closeButtonBackground.heightAnchor.constraint(equalToConstant: closeButtonSize),

      // Close button constraints
      closeButton.centerXAnchor.constraint(equalTo: closeButtonBackground.centerXAnchor),
      closeButton.centerYAnchor.constraint(equalTo: closeButtonBackground.centerYAnchor),
      closeButton.widthAnchor.constraint(equalToConstant: 12),
      closeButton.heightAnchor.constraint(equalToConstant: 12),
    ])

    closeButton.target = self
    closeButton.action = #selector(removeButtonClicked)

    setCloseButtonVisible(false, animated: false)
  }

  private func configureCloseButtonBackground(_ view: NSVisualEffectView) {
    view.material = .hudWindow
    view.blendingMode = .withinWindow
    view.state = .active
    view.wantsLayer = true
    view.layer?.cornerRadius = closeButtonSize / 2
    view.layer?.cornerCurve = .continuous
    view.layer?.masksToBounds = true
  }

  private func configureCloseButton(_ button: NSButton) {
    button.bezelStyle = .regularSquare
    button.isBordered = false
    button.image = NSImage(systemSymbolName: "xmark", accessibilityDescription: "Remove")
    button.imagePosition = .imageOnly
    button.contentTintColor = .labelColor
  }

  private func setCloseButtonVisible(_ visible: Bool, animated: Bool) {
    closeButton.isEnabled = visible
    let alpha: CGFloat = visible ? 1 : 0
    if animated {
      NSAnimationContext.runAnimationGroup { context in
        context.duration = 0.15
        if visible {
          closeButtonBackground.isHidden = false
        }
        closeButtonBackground.animator().alphaValue = alpha
        context.completionHandler = {
          if !visible {
            self.closeButtonBackground.isHidden = true
          }
        }
      }
    } else {
      closeButtonBackground.alphaValue = alpha
      closeButtonBackground.isHidden = !visible
    }
  }

  override func updateTrackingAreas() {
    super.updateTrackingAreas()

    if let hoverTrackingArea {
      removeTrackingArea(hoverTrackingArea)
    }

    let options: NSTrackingArea.Options = [
      .activeInKeyWindow,
      .mouseEnteredAndExited,
      .inVisibleRect,
    ]
    let trackingArea = NSTrackingArea(rect: bounds, options: options, owner: self, userInfo: nil)
    addTrackingArea(trackingArea)
    hoverTrackingArea = trackingArea
  }

  override func mouseEntered(with event: NSEvent) {
    super.mouseEntered(with: event)
    setCloseButtonVisible(true, animated: true)
  }

  override func mouseExited(with event: NSEvent) {
    super.mouseExited(with: event)
    setCloseButtonVisible(false, animated: true)
  }

  private func setupContextMenu() {
    let menu = NSMenu()
    
    let removeItem = NSMenuItem(title: String(localized: "Remove"), action: #selector(removeButtonClicked), keyEquivalent: "")
    removeItem.image = NSImage(systemSymbolName: "trash", accessibilityDescription: nil)
    menu.addItem(removeItem)
    
    let copyItem = NSMenuItem(title: String(localized: "Copy"), action: #selector(copyImage), keyEquivalent: "")
    copyItem.image = NSImage(systemSymbolName: "document.on.document", accessibilityDescription: nil)
    menu.addItem(copyItem)

    originalOption.install(in: menu)
    self.menu = menu
  }

  @objc private func removeButtonClicked() {
    onRemove?()
  }

  @objc private func copyImage() {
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

  // Override keyDown to handle delete key
  override func keyDown(with event: NSEvent) {
    if event.keyCode == 51 { // Delete key
      removeButtonClicked()
    } else if event.keyCode == 49 { // space key
      showQuickLookPreview()
    } else if event.keyCode == 53 { // Escape key
      showQuickLookPreview() // toggle
    } else {
      super.keyDown(with: event)
    }
  }

  // Override acceptsFirstResponder to allow focus

  override var acceptsFirstResponder: Bool {
    true
  }

  override var intrinsicContentSize: NSSize {
    NSSize(width: width, height: height)
  }

  override func becomeFirstResponder() -> Bool {
    let success = super.becomeFirstResponder()
    if success {
      layer?.opacity = 0.8
    }
    return success
  }

  override func resignFirstResponder() -> Bool {
    let success = super.resignFirstResponder()
    if success {
      layer?.opacity = 1
    }
    return success
  }

  override func mouseDown(with event: NSEvent) {
    super.mouseDown(with: event)
    window?.makeFirstResponder(self)
    showQuickLookPreview()
  }

  // Quick Look
  private var tempImageURL: URL?
  var previewItemTitle: String? {
    String(localized: "Image Preview")
  }

  // QLPreviewItem protocol implementation
  @objc var previewItemURL: URL? {
    if tempImageURL == nil {
      // Create temporary file for Quick Look
      if let image = imageView.image,
         let data = image.tiffRepresentation,
         let tempDir = try? FileManager.default.url(
           for: .itemReplacementDirectory,
           in: .userDomainMask,
           appropriateFor: FileManager.default.temporaryDirectory,
           create: true
         )
      {
        let tempFileURL = tempDir.appendingPathComponent(UUID().uuidString + ".tiff")
        try? data.write(to: tempFileURL)
        tempImageURL = tempFileURL
      }
    }
    return tempImageURL
  }

  private var sourceFrame: NSRect?

  @objc private func showQuickLookPreview() {
    guard let panel = QLPreviewPanel.shared() else { return }

    // Store original frame for animation
    sourceFrame = window?.convertToScreen(convert(bounds, to: nil))

    if panel.isShowing(self) {
      panel.close()
    } else {
      panel.show(self)
    }
  }

  override func acceptsPreviewPanelControl(_ panel: QLPreviewPanel!) -> Bool {
    true
  }

  override func beginPreviewPanelControl(_ panel: QLPreviewPanel!) {
    panel.begin(self)
  }

  override func endPreviewPanelControl(_ panel: QLPreviewPanel!) {
    panel.end(self)
  }

  override func viewWillMove(toWindow newWindow: NSWindow?) {
    super.viewWillMove(toWindow: newWindow)
    if newWindow == nil { QLPreviewPanel.stopShowing(self) }
  }

  isolated deinit {
    QLPreviewPanel.stopShowing(self)
    // Clean up temporary file
    if let tempURL = tempImageURL {
      try? FileManager.default.removeItem(at: tempURL)
    }
  }
}

// Add QuickLook panel delegate support
extension ImageAttachmentView: QLPreviewPanelDataSource, QLPreviewPanelDelegate {
  func numberOfPreviewItems(in panel: QLPreviewPanel!) -> Int {
    1
  }

  func previewPanel(_ panel: QLPreviewPanel!, previewItemAt index: Int) -> QLPreviewItem! {
    self
  }

  // Close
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

  // Animation
  func previewPanel(
    _ panel: QLPreviewPanel!,
    transitionImageFor item: QLPreviewItem!,
    contentRect: UnsafeMutablePointer<NSRect>!
  ) -> Any! {
    imageView.image
  }

  func previewPanel(_ panel: QLPreviewPanel!, sourceFrameOnScreenFor item: QLPreviewItem!) -> NSRect {
    sourceFrame ?? .zero
  }
}
