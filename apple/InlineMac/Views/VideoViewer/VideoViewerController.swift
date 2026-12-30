import AppKit
import AVFoundation
import AVKit
import Combine
import GRDB
import InlineKit
import Quartz

/// The window that plays a chat video, at once and while it downloads. There is one: opening another
/// video reuses it. It outlives its window being closed, and holds the player while a video runs in
/// Picture in Picture with the window hidden.
@MainActor
final class VideoViewerController: NSWindowController, NSWindowDelegate {
  private static var shared: VideoViewerController?

  /// Opens a message's video, continuing from where it plays in the chat or where it was left.
  static func open(
    video: VideoInfo, message: Message, title: String? = nil, thumbnail: NSImage? = nil, from window: NSWindow?
  ) {
    viewer().show(
      Item(
        video: video, message: message, file: nil,
        title: title ?? String(localized: "Video"), thumbnail: thumbnail
      ),
      from: window
    )
  }

  /// Opens a file that belongs to no message, such as a video still in the composer.
  static func open(file: URL, thumbnail: NSImage? = nil, from window: NSWindow?) {
    viewer().show(
      Item(video: nil, message: nil, file: file, title: String(localized: "Video"), thumbnail: thumbnail),
      from: window
    )
  }

  /// Stops any video, also one in Picture in Picture, and closes the window.
  static func closeIfOpen() {
    shared?.finish()
  }

  private static func viewer() -> VideoViewerController {
    if let shared { return shared }
    let viewer = VideoViewerController()
    shared = viewer
    return viewer
  }

  private struct Item {
    let video: VideoInfo?
    let message: Message?
    let file: URL?
    let title: String
    let thumbnail: NSImage?

    var key: MediaPlaybackKey? {
      guard let video, let message else { return nil }
      return MediaPlaybackKey(video: video, in: message)
    }

    var duration: Double { Double(video?.video.duration ?? 0) }

    /// The picture's size as far as it is known before the video loads.
    var size: CGSize {
      if let width = video?.video.width, let height = video?.video.height, width > 0, height > 0 {
        return CGSize(width: width, height: height)
      }
      guard let thumbnail, thumbnail.size.width > 0, thumbnail.size.height > 0 else {
        return CGSize(width: 1_280, height: 720)
      }
      let scale = 1_280 / max(thumbnail.size.width, thumbnail.size.height)
      return CGSize(width: thumbnail.size.width * scale, height: thumbnail.size.height * scale)
    }

    var localFile: URL? {
      let url = file ?? video?.video.localPath.map { FileCache.getUrl(for: .videos, localPath: $0) }
      guard let url, FileManager.default.fileExists(atPath: url.path) else { return nil }
      return url
    }

    func isSameVideo(as other: Item) -> Bool {
      if let file { return file == other.file }
      guard let key else { return false }
      return key == other.key
    }
  }

  private let root = NSView()
  private let failureView = NSView()
  private let replyButton = NSButton()
  private let forwardButton = NSButton()
  private let shareButton = NSButton()

  private var item: Item? {
    didSet {
      // Only a message that was sent can be answered or forwarded.
      let isMessage = item?.message?.canReply == true
      replyButton.isHidden = !isMessage
      forwardButton.isHidden = !isMessage
    }
  }

  /// The window the video was opened from, where its message is answered or forwarded.
  private weak var sourceWindow: NSWindow?
  private var player: MediaVideoPlayer?
  private var playerView: AVPlayerView?
  private var overlay: VideoViewerOverlayView?
  private var readyObservation: NSKeyValueObservation?
  private var downloadObservation: AnyCancellable?
  private var spinnerTask: Task<Void, Never>?
  private var videoSize = CGSize(width: 16, height: 9)
  /// The video's shape changed in full screen; the window takes it on the way out.
  private var needsPlacement = false
  /// Counts the videos shown, so late results for an earlier one are dropped.
  private var generation = 0
  /// Whether this viewer holds its one pause of the videos playing in chats.
  private var pausesChats = false
  private var isPlayerFullScreen = false
  private var isInPictureInPicture = false
  private var isRestoringFromPictureInPicture = false

  /// The video's file, once there is one to share.
  private var localFile: URL? {
    didSet { shareButton.isEnabled = localFile != nil }
  }

  private init() {
    let window = VideoViewerWindow(
      contentRect: NSRect(x: 0, y: 0, width: 960, height: 540),
      styleMask: [.titled, .closable, .miniaturizable, .resizable, .fullSizeContentView],
      backing: .buffered, defer: false
    )
    super.init(window: window)
    window.titlebarAppearsTransparent = true
    window.titlebarSeparatorStyle = .none
    window.appearance = NSAppearance(named: .darkAqua)
    window.backgroundColor = .black
    window.isReleasedWhenClosed = false
    window.isRestorable = false
    window.tabbingMode = .disallowed
    window.animationBehavior = .documentWindow
    window.collectionBehavior = [.moveToActiveSpace, .fullScreenPrimary]
    window.delegate = self
    window.onEscape = { [weak self] in self?.handleEscape() ?? false }
    root.wantsLayer = true
    root.layer?.backgroundColor = NSColor.black.cgColor
    window.contentView = root
    setupFailureView()
    setupTitleBarButtons(in: window)
  }

  @available(*, unavailable)
  required init?(coder _: NSCoder) {
    fatalError("init(coder:) has not been implemented")
  }

  private func setupFailureView() {
    failureView.wantsLayer = true
    failureView.layer?.backgroundColor = NSColor.black.withAlphaComponent(0.6).cgColor
    failureView.isHidden = true
    failureView.frame = root.bounds
    failureView.autoresizingMask = [.width, .height]
    let label = NSTextField(labelWithString: String(localized: "Couldn’t play this file"))
    label.font = .systemFont(ofSize: 13, weight: .medium)
    label.textColor = .white
    let button = NSButton(title: String(localized: "Try Again"), target: self, action: #selector(tryAgain))
    button.bezelStyle = .rounded
    let stack = NSStackView(views: [label, button])
    stack.orientation = .vertical
    stack.spacing = 12
    stack.translatesAutoresizingMaskIntoConstraints = false
    failureView.addSubview(stack)
    NSLayoutConstraint.activate([
      stack.centerXAnchor.constraint(equalTo: failureView.centerXAnchor),
      stack.centerYAnchor.constraint(equalTo: failureView.centerYAnchor),
    ])
    root.addSubview(failureView)
  }

  /// Reply and Forward for a message's video, then Share.
  private func setupTitleBarButtons(in window: NSWindow) {
    let buttons = [
      (replyButton, "arrowshape.turn.up.left", String(localized: "Reply"), #selector(reply)),
      (forwardButton, "arrowshape.turn.up.right", String(localized: "Forward"), #selector(forward)),
      (shareButton, "square.and.arrow.up", String(localized: "Share"), #selector(share)),
    ]
    let container = NSView(frame: NSRect(x: 0, y: 0, width: 12 + 28 * buttons.count, height: 28))
    for (index, (button, symbol, title, action)) in buttons.enumerated() {
      button.image = NSImage(systemSymbolName: symbol, accessibilityDescription: title)
      button.imagePosition = .imageOnly
      button.isBordered = false
      button.toolTip = title
      button.target = self
      button.action = action
      button.frame = NSRect(x: 4 + 28 * index, y: 2, width: 28, height: 24)
      button.autoresizingMask = [.minYMargin, .maxYMargin]
      container.addSubview(button)
    }
    replyButton.isHidden = true
    forwardButton.isHidden = true
    shareButton.isEnabled = false
    let accessory = NSTitlebarAccessoryViewController()
    accessory.layoutAttribute = .trailing
    accessory.view = container
    window.addTitlebarAccessoryViewController(accessory)
  }

  // MARK: - Showing a video

  private func show(_ newItem: Item, from source: NSWindow?) {
    // A photo or file open in Quick Look gives way to the video, as it does to another photo.
    if QLPreviewPanel.sharedPreviewPanelExists(), let panel = QLPreviewPanel.shared(), panel.isVisible {
      panel.orderOut(nil)
    }
    sourceWindow = source
    let isSame = item.map(newItem.isSameVideo(as:)) ?? false
    if isSame, !isInPictureInPicture, let player, !player.isFailed {
      present()
      return
    }
    // Read before the chat pauses, which stops its player.
    let startTime = (isSame ? player?.currentTime : newItem.key.flatMap { InlineVideoPlayback.shared.currentTime(for: $0) })
      .flatMap { $0 > 0 ? $0 : nil }
    item = newItem
    localFile = newItem.localFile
    // Before the chat's player and the last one here close, so a download they share with this one goes on.
    let next = makePlayer(for: newItem, startTime: startTime)
    endPlayer()
    pauseChats()

    window?.title = newItem.title
    videoSize = newItem.size
    placeWindow(on: source?.screen ?? window?.screen ?? NSScreen.main)
    start(next)
    present()
  }

  private func makePlayer(for item: Item, startTime: Double?) -> MediaVideoPlayer? {
    let url: URL
    var stream: NativeVideoStream?
    if let localFile {
      url = localFile
    } else if let video = item.video, let message = item.message {
      stream = FileDownloader.shared.videoStream(video: video, for: message)
      guard let source = stream?.asset.url ?? video.video.cdnUrl.flatMap({ URL(string: $0) }) else { return nil }
      url = source
    } else {
      return nil
    }
    let player = MediaVideoPlayer(
      url: url, stream: stream, fallbackDuration: item.duration, hasAudio: item.video?.video.hasAudio,
      position: item.key, startTime: startTime
    )
    player.loops = Self.loops(item.duration)
    return player
  }

  private static func loops(_ duration: Double) -> Bool {
    duration > 0 && duration <= MediaVideoPlayer.loopingDuration
  }

  /// Plays `next` in a view of its own, so nothing of the last video (its picture, Picture in Picture,
  /// full screen) carries over. Nil shows the failure.
  private func start(_ next: MediaVideoPlayer?) {
    guard let next else {
      failureView.isHidden = false
      return
    }
    failureView.isHidden = true
    player = next
    next.onUpdate = { [weak self] in self?.playerDidUpdate() }

    let view = AVPlayerView(frame: root.bounds)
    view.autoresizingMask = [.width, .height]
    view.controlsStyle = .floating
    view.allowsPictureInPicturePlayback = true
    view.showsFullScreenToggleButton = true
    view.updatesNowPlayingInfoCenter = true
    view.allowsVideoFrameAnalysis = false
    view.delegate = self
    view.pictureInPictureDelegate = self
    view.player = next.player
    root.addSubview(view, positioned: .below, relativeTo: failureView)
    playerView = view

    // The player view is opaque, so the thumbnail sits over its picture and under its controls.
    let overlay = VideoViewerOverlayView()
    let host = view.contentOverlayView
    overlay.frame = host?.bounds ?? root.bounds
    overlay.autoresizingMask = [.width, .height]
    if let host {
      host.addSubview(overlay)
    } else {
      root.addSubview(overlay, positioned: .below, relativeTo: failureView)
    }
    self.overlay = overlay
    showThumbnail(in: overlay)
    readyObservation = view.observe(\.isReadyForDisplay, options: [.new]) { [weak self] _, _ in
      Task { @MainActor [weak self] in self?.hideThumbnailIfReady() }
    }

    observeDownload()
    next.play()
  }

  private func present() {
    guard let window else { return }
    if window.isMiniaturized { window.deminiaturize(nil) }
    window.makeKeyAndOrderFront(nil)
    if let playerView { window.makeFirstResponder(playerView) }
  }

  private func showThumbnail(in overlay: VideoViewerOverlayView) {
    // What the row showed may be only its tiny placeholder.
    overlay.image = item?.thumbnail
    guard let size = item?.video?.thumbnail?.bestPhotoSize() else { return }
    let url = size.localPath.map { FileCache.getUrl(for: .photos, localPath: $0) }
      ?? size.cdnUrl.flatMap { URL(string: $0) }
    guard let url else { return }
    ImageCacheManager.shared.image(for: url, loadSync: true) { [weak self, weak overlay] image in
      // The video itself may have appeared while this loaded.
      guard let self, let overlay, overlay === self.overlay, playerView?.isReadyForDisplay != true, let image
      else { return }
      overlay.image = image
    }
  }

  private func hideThumbnailIfReady() {
    guard playerView?.isReadyForDisplay == true else { return }
    overlay?.image = nil
  }

  /// Enables sharing once the video that is playing has finished downloading.
  private func observeDownload() {
    downloadObservation = nil
    guard localFile == nil, let videoId = item?.video?.id else { return }
    let generation = generation
    downloadObservation = FileDownloader.shared.videoProgressPublisher(videoId: videoId)
      .filter(\.isComplete)
      .receive(on: DispatchQueue.main)
      .sink { [weak self] _ in
        Task { @MainActor [weak self] in
          let path = try? await AppDatabase.shared.reader.read { db in
            try Video.filter(Video.Columns.id == videoId).fetchOne(db)?.localPath
          }
          guard let self, self.generation == generation, let path else { return }
          let file = FileCache.getUrl(for: .videos, localPath: path)
          if FileManager.default.fileExists(atPath: file.path) { localFile = file }
        }
      }
  }

  // MARK: - Player state

  private func playerDidUpdate() {
    guard let player else { return }
    hideThumbnailIfReady()
    if let size = player.player.currentItem?.presentationSize, size.width > 0, size.height > 0 {
      correctSize(size)
    }
    // A file outside any message says how long it is only once it has loaded.
    if item?.duration == 0, player.duration > 0 { player.loops = Self.loops(player.duration) }
    if player.isFailed { failureView.isHidden = false }
    // Audio that goes on playing beside a muted video keeps the media keys.
    let ownsControls = !player.player.isMuted || !AudioPlaybackCenter.shared.isPlaying
    if playerView?.updatesNowPlayingInfoCenter != ownsControls { playerView?.updatesNowPlayingInfoCenter = ownsControls }
    updateSpinner(isBuffering: player.isBuffering)
  }

  /// Most waits are too short to be worth a spinner.
  private func updateSpinner(isBuffering: Bool) {
    guard isBuffering else {
      spinnerTask?.cancel()
      spinnerTask = nil
      overlay?.isSpinning = false
      return
    }
    guard spinnerTask == nil else { return }
    spinnerTask = Task { [weak self] in
      try? await Task.sleep(for: .milliseconds(250))
      guard !Task.isCancelled else { return }
      self?.overlay?.isSpinning = true
    }
  }

  @objc private func tryAgain() {
    guard let item else { return }
    if localFile == nil { localFile = item.localFile }
    let next = makePlayer(for: item, startTime: nil)
    endPlayer()
    start(next)
    if let playerView { window?.makeFirstResponder(playerView) }
  }

  // MARK: - Window size

  /// The message can be wrong about the picture's shape, and a file in the composer says nothing.
  private func correctSize(_ size: CGSize) {
    let aspect = size.width / size.height
    guard abs(aspect - videoSize.width / videoSize.height) > 0.01 * aspect else { return }
    videoSize = size
    placeWindow(on: window?.screen ?? NSScreen.main)
  }

  private static let minimumLongSide: CGFloat = 480

  private func placeWindow(on screen: NSScreen?) {
    guard let window else { return }
    needsPlacement = window.styleMask.contains(.fullScreen)
    guard !needsPlacement else { return }
    let visible = screen?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1_280, height: 800)
    // A small clip grows only to a size its controls fit in; a large one shrinks to fit the screen.
    let grow = max(1, Self.minimumLongSide / max(videoSize.width, videoSize.height))
    let scale = min(grow, visible.width * 0.8 / videoSize.width, visible.height * 0.8 / videoSize.height)
    let size = NSSize(width: (videoSize.width * scale).rounded(), height: (videoSize.height * scale).rounded())
    let minimumScale = min(1, 320 / max(size.width, size.height))
    window.contentMinSize = NSSize(width: size.width * minimumScale, height: size.height * minimumScale)
    window.contentAspectRatio = videoSize
    var frame = window.frameRect(forContentRect: NSRect(origin: .zero, size: size))
    frame.origin = NSPoint(x: (visible.midX - frame.width / 2).rounded(), y: (visible.midY - frame.height / 2).rounded())
    window.setFrame(frame, display: true)
  }

  func windowWillEnterFullScreen(_: Notification) {
    // Setting increments drops the locked aspect ratio, which would keep the window from filling the screen.
    window?.resizeIncrements = NSSize(width: 1, height: 1)
  }

  func windowDidExitFullScreen(_: Notification) {
    if needsPlacement { placeWindow(on: window?.screen) } else { window?.contentAspectRatio = videoSize }
    if isInPictureInPicture { window?.orderOut(nil) }
  }

  // MARK: - Closing

  func windowWillClose(_: Notification) {
    endPlayback()
  }

  private func handleEscape() -> Bool {
    // AVKit leaves its own full screen.
    guard let window, !isPlayerFullScreen else { return false }
    if window.styleMask.contains(.fullScreen) {
      window.toggleFullScreen(nil)
    } else {
      window.performClose(nil)
    }
    return true
  }

  private func finish() {
    endPlayback()
    window?.close()
  }

  private func endPlayback() {
    endPlayer()
    item = nil
    localFile = nil
    resumeChats()
  }

  /// Stops the video, which saves its position, and takes down its view.
  private func endPlayer() {
    generation += 1
    spinnerTask?.cancel()
    spinnerTask = nil
    readyObservation?.invalidate()
    readyObservation = nil
    downloadObservation = nil
    isInPictureInPicture = false
    isRestoringFromPictureInPicture = false
    isPlayerFullScreen = false
    overlay?.removeFromSuperview()
    overlay = nil
    if let playerView {
      playerView.delegate = nil
      playerView.pictureInPictureDelegate = nil
      playerView.allowsPictureInPicturePlayback = false
      playerView.player = nil
      playerView.removeFromSuperview()
    }
    playerView = nil
    player?.onUpdate = nil
    player?.stop()
    player = nil
  }

  private func pauseChats() {
    guard !pausesChats else { return }
    pausesChats = true
    InlineVideoPlayback.shared.pause(.viewer)
  }

  private func resumeChats() {
    guard pausesChats else { return }
    pausesChats = false
    InlineVideoPlayback.shared.resume(.viewer)
  }

  // MARK: - Reply, forward and share

  /// The viewer closes for what goes on in the chat, as the gallery on the iPhone does.
  @objc private func reply() {
    guard let message = item?.message else { return }
    finish()
    MainWindowOpenCoordinator.shared.reply(to: message, from: sourceWindow)
  }

  @objc private func forward() {
    guard let message = item?.message else { return }
    finish()
    MainWindowOpenCoordinator.shared.forward(message, from: sourceWindow)
  }

  @objc private func share() {
    guard let localFile else { return }
    NSSharingServicePicker(items: [localFile as NSURL])
      .show(relativeTo: shareButton.bounds, of: shareButton, preferredEdge: .minY)
  }
}

// MARK: - Full screen and Picture in Picture

extension VideoViewerController: AVPlayerViewDelegate, AVPlayerViewPictureInPictureDelegate {
  func playerViewDidEnterFullScreen(_ playerView: AVPlayerView) {
    guard playerView === self.playerView else { return }
    isPlayerFullScreen = true
  }

  func playerViewDidExitFullScreen(_ playerView: AVPlayerView) {
    guard playerView === self.playerView else { return }
    isPlayerFullScreen = false
  }

  func playerViewShouldAutomaticallyDismissAtPicture(inPictureStart _: AVPlayerView) -> Bool {
    // The window is hidden here rather than left in the Dock.
    false
  }

  func playerViewDidStartPicture(inPicture playerView: AVPlayerView) {
    guard playerView === self.playerView, let window else { return }
    isInPictureInPicture = true
    // A full-screen window has to leave its space first; `windowDidExitFullScreen` then hides it.
    if window.styleMask.contains(.fullScreen) {
      window.toggleFullScreen(nil)
    } else {
      window.orderOut(nil)
    }
  }

  func playerView(
    _ playerView: AVPlayerView,
    restoreUserInterfaceForPictureInPictureStopWithCompletionHandler completionHandler: @escaping @Sendable (Bool) -> Void
  ) {
    guard playerView === self.playerView else {
      completionHandler(false)
      return
    }
    isRestoringFromPictureInPicture = true
    NSApp.activate(ignoringOtherApps: true)
    present()
    completionHandler(true)
  }

  func playerViewDidStopPicture(inPicture playerView: AVPlayerView) {
    guard playerView === self.playerView else { return }
    let isRestoring = isRestoringFromPictureInPicture
    isInPictureInPicture = false
    isRestoringFromPictureInPicture = false
    if !isRestoring { finish() }
  }
}

// MARK: - Views

private final class VideoViewerWindow: NSWindow {
  /// Returns whether it handled the key.
  var onEscape: (() -> Bool)?

  override func sendEvent(_ event: NSEvent) {
    // Before the player view, which keeps Escape to itself.
    if event.type == .keyDown, event.keyCode == 53, attachedSheet == nil,
       event.modifierFlags.intersection([.command, .control, .option, .shift]).isEmpty,
       onEscape?() == true
    {
      return
    }
    super.sendEvent(event)
  }
}

/// The thumbnail shown until the video has a picture, and the spinner while it waits for data.
private final class VideoViewerOverlayView: NSView {
  private let spinner = NSProgressIndicator()

  var image: NSImage? {
    didSet { layer?.contents = image }
  }

  var isSpinning = false {
    didSet {
      guard isSpinning != oldValue else { return }
      spinner.isHidden = !isSpinning
      isSpinning ? spinner.startAnimation(nil) : spinner.stopAnimation(nil)
    }
  }

  init() {
    super.init(frame: .zero)
    wantsLayer = true
    layer?.contentsGravity = .resizeAspect
    spinner.style = .spinning
    spinner.isHidden = true
    addSubview(spinner)
  }

  @available(*, unavailable)
  required init?(coder _: NSCoder) {
    fatalError("init(coder:) has not been implemented")
  }

  override func layout() {
    super.layout()
    let size: CGFloat = 32
    spinner.frame = NSRect(x: bounds.midX - size / 2, y: bounds.midY - size / 2, width: size, height: size)
  }

  /// Clicks belong to the player.
  override func hitTest(_: NSPoint) -> NSView? { nil }
}
