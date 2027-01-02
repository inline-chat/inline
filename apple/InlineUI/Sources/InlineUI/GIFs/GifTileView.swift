import CoreGraphics
import ImageIO
import InlineKit
import InlineProtocol

#if os(macOS)
import AppKit
#else
import UIKit
#endif

/// One GIF of a picker, playing.
@MainActor
public final class GifTileView: GifPlatformView {
  /// Off for cells that are kept for reuse: they stop playing and stop loading.
  public var isOnScreen = true { didSet { if isOnScreen != oldValue { load() } } }

  private let video = LoopingVideoView(frame: .zero)
  private var gif: PickableGif?
  private var loading: Task<Void, Never>?

  override public init(frame: CGRect) {
    super.init(frame: frame)
    #if os(macOS)
    wantsLayer = true
    layer?.masksToBounds = true
    layer?.cornerRadius = 6
    layer?.cornerCurve = .continuous
    #else
    clipsToBounds = true
    isUserInteractionEnabled = false
    layer.cornerRadius = 6
    layer.cornerCurve = .continuous
    backgroundColor = .quaternarySystemFill
    #endif
    addSubview(video)
  }

  @available(*, unavailable)
  required init?(coder _: NSCoder) { fatalError() }

  public func show(_ gif: PickableGif?) {
    guard gif != self.gif else { return }
    self.gif = gif
    video.show(nil)
    video.still = nil
    load()
  }

  private func load() {
    loading?.cancel()
    loading = nil
    video.playsWhenVisible = isOnScreen
    guard isOnScreen, let gif else { return }
    let file = gif.cachedFile
    // Inline's still is a tiny one, only for as long as there is no file to make a better one from.
    if video.still == nil, file == nil || gif.stillAddress != nil { video.still = gif.cachedStill }
    if let file {
      video.show(file)
      return
    }
    loading = Task { [weak self] in
      if self?.video.still == nil, let address = gif.stillAddress,
         let file = try? await RemoteMediaFiles.file(address), let image = await VideoStills.still(of: file),
         !Task.isCancelled
      {
        self?.video.still = image
      }
      // Offline or refused: the still stays, and the next time the tile comes on screen asks again.
      guard let file = try? await gif.file(), !Task.isCancelled else { return }
      self?.video.show(file)
      if gif.stillAddress == nil, let image = await VideoStills.still(of: file), !Task.isCancelled {
        self?.video.still = image
      }
    }
  }

  #if os(macOS)
  override public var wantsUpdateLayer: Bool { true }
  override public func updateLayer() { layer?.backgroundColor = NSColor.quaternarySystemFill.cgColor }
  override public func hitTest(_: NSPoint) -> NSView? { nil }

  override public func setFrameSize(_ size: NSSize) {
    super.setFrameSize(size)
    video.frame = bounds
  }
  #else
  override public func layoutSubviews() {
    super.layoutSubviews()
    video.frame = bounds
  }
  #endif

  isolated deinit { loading?.cancel() }
}

extension PickableGif {
  /// The file the picker plays, when it is on this device.
  var cachedFile: URL? {
    switch self {
    case let .inline(gif): GifFiles.cached(gif.id)
    case let .klipy(gif): RemoteMediaFiles.cached(gif.preview)
    }
  }

  func file() async throws -> URL {
    switch self {
    case let .inline(gif): try await GifFiles.file(for: gif)
    case let .klipy(gif): try await RemoteMediaFiles.file(gif.preview)
    }
  }

  /// A still that is quicker to get than the video. Inline's GIFs come with a tiny one.
  var stillAddress: String? {
    guard case let .klipy(gif) = self, gif.video.hasStillURL else { return nil }
    return gif.video.stillURL
  }

  var cachedStill: CGImage? {
    switch self {
    case let .inline(gif):
      gif.video.photo.sizes.first { !$0.bytes.isEmpty }
        .flatMap { InlineTinyThumbnailDecoder.decodeJPEGData(from: $0.bytes) }
        .flatMap { CGImageSourceCreateWithData($0 as CFData, nil) }
        .flatMap { CGImageSourceCreateImageAtIndex($0, 0, nil) }
    case .klipy: stillAddress.flatMap(RemoteMediaFiles.cached).flatMap(VideoStills.cached)
    }
  }
}
