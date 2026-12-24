import CoreGraphics
import Foundation
import IOSurface
import QuartzCore

/// What a sticker view shows.
public struct StickerAsset: Sendable {
  public let id: Int64
  public let format: StickerFileFormat
  /// Reads the file, downloading it first when needed.
  public let load: @Sendable () async throws -> Data

  public init(id: Int64, format: StickerFileFormat, load: @escaping @Sendable () async throws -> Data) {
    self.id = id
    self.format = format
    self.load = load
  }
}

struct StickerPlaybackKey: Hashable {
  let id: Int64
  let side: Int
}

/// Draws one sticker's frames, off the main thread, onto a few surfaces it takes turns with.
final class StickerRenderer: @unchecked Sendable {
  // Everything below is used on `queue` only.
  private let frames: StickerFrames
  private var surfaces: [IOSurface] = []
  private let queue: DispatchQueue

  let duration: TimeInterval
  let isAnimated: Bool
  /// Immutable, so it can be asked from any thread.
  func frame(at time: TimeInterval) -> Int { frames.frame(at: time) }
  func start(of frame: Int) -> TimeInterval { frames.starts[frame] }

  /// Three threads draw every sticker on screen. When they can't keep up, frames are skipped.
  private static let threads = (0 ..< 3).map {
    DispatchQueue(label: "chat.inline.stickers.\($0)", qos: .userInitiated, autoreleaseFrequency: .workItem)
  }

  init?(_ data: Data, asset: StickerAsset, side: Int) {
    guard let frames = StickerFrames.open(data, format: asset.format, side: side) else { return nil }
    self.frames = frames
    duration = frames.duration
    isAnimated = frames.starts.count > 1
    queue = DispatchQueue(
      label: "chat.inline.sticker", target: Self.threads[Int(asset.id.magnitude % UInt64(Self.threads.count))]
    )
  }

  func draw(_ frame: Int) async -> IOSurface? {
    await onQueue { self.drawNow { self.frames.draw(frame, on: $0) } }
  }

  /// The picture for a sticker that isn't moving, and which frame it is.
  func drawStill() async -> (surface: IOSurface?, frame: Int) {
    await onQueue {
      var still: Int?
      let surface = self.drawNow {
        still = self.frames.drawStill(on: $0)
        return still != nil
      }
      return (surface, still ?? 0)
    }
  }

  private func onQueue<Value>(_ work: @escaping @Sendable () -> sending Value) async -> sending Value {
    await withCheckedContinuation { continuation in
      queue.async { continuation.resume(returning: work()) }
    }
  }

  private func drawNow(_ draw: (StickerCanvas) -> Bool) -> IOSurface? {
    guard let surface = freeSurface() else { return nil }
    guard surface.lock(options: [], seed: nil) == KERN_SUCCESS else { return nil }
    defer { surface.unlock(options: [], seed: nil) }
    let canvas = StickerCanvas(
      pixels: surface.baseAddress, width: surface.width, height: surface.height, bytesPerRow: surface.bytesPerRow
    )
    return draw(canvas) ? surface : nil
  }

  /// One the screen isn't showing. A surface being shown must not change under it.
  private func freeSurface() -> IOSurface? {
    if let index = surfaces.firstIndex(where: { !$0.isInUse }) {
      // Moved to the back, so each stays untouched for as long as it can.
      let surface = surfaces.remove(at: index)
      surfaces.append(surface)
      return surface
    }
    guard surfaces.count < 4, let surface = Self.makeSurface(width: frames.width, height: frames.height) else { return nil }
    surfaces.append(surface)
    return surface
  }

  private static func makeSurface(width: Int, height: Int) -> IOSurface? {
    let bytesPerRow = IOSurfaceAlignProperty(kIOSurfaceBytesPerRow, width * 4)
    guard let surface = IOSurface(properties: [
      .width: width, .height: height, .bytesPerElement: 4, .bytesPerRow: bytesPerRow,
      .pixelFormat: kCVPixelFormatType_32BGRA,
    ]) else { return nil }
    if let space = CGColorSpace(name: CGColorSpace.sRGB)?.copyPropertyList() {
      IOSurfaceSetValue(surface, kIOSurfaceColorSpace, space)
    }
    return surface
  }
}

/// A sticker being shown at one size. Layers showing the same one share it, so a sticker that is on
/// screen five times is drawn once, and all five move together.
@MainActor
final class StickerPlayback {
  let key: StickerPlaybackKey
  /// Nil until the file is there, and for good when it can't be drawn.
  private var renderer: StickerRenderer?
  private(set) var surface: IOSurface?
  private var viewers: [ObjectIdentifier: Viewer] = [:]
  private var time: TimeInterval = 0
  private var shownFrame: Int?
  /// The frame shown while nothing moves, once it has been found.
  private var stillFrame: Int?
  private var isDrawing = false
  private weak var player: StickerPlayer?
  private var loading: Task<Void, Never>?

  private struct Viewer {
    weak var layer: StickerLayer?
    var isPlaying: Bool
  }

  init(key: StickerPlaybackKey, asset: StickerAsset, surface: IOSurface?, player: StickerPlayer) {
    self.key = key
    self.player = player
    self.surface = surface
    loading = Task { [weak self] in
      let renderer = await Self.open(asset, side: key.side)
      guard !Task.isCancelled else { return }
      self?.finishLoading(renderer)
    }
  }

  @concurrent
  private static func open(_ asset: StickerAsset, side: Int) async -> StickerRenderer? {
    var wait = 1
    while !Task.isCancelled {
      if let data = try? await asset.load() { return StickerRenderer(data, asset: asset, side: side) }
      // Offline, or the server is busy. This goes on for as long as the sticker is being looked at.
      try? await Task.sleep(for: .seconds(wait))
      wait = min(wait * 2, 30)
    }
    return nil
  }

  private func finishLoading(_ renderer: StickerRenderer?) {
    self.renderer = renderer
    drawIfNeeded()
    player?.updateClock()
  }

  var isEmpty: Bool { viewers.isEmpty }
  var wantsFrames: Bool {
    guard let renderer, renderer.isAnimated else { return false }
    return viewers.values.contains(where: \.isPlaying)
  }

  func add(_ layer: StickerLayer, isPlaying: Bool) {
    viewers[ObjectIdentifier(layer)] = Viewer(layer: layer, isPlaying: isPlaying)
    if let surface { layer.show(surface) }
    drawIfNeeded()
  }

  func remove(_ layer: StickerLayer) {
    viewers[ObjectIdentifier(layer)] = nil
  }

  func stop() { loading?.cancel() }

  func setPlaying(_ isPlaying: Bool, for layer: StickerLayer) {
    viewers[ObjectIdentifier(layer)]?.isPlaying = isPlaying
  }

  /// Not when it only stops for a while: then it stays where it is.
  private var needsStill: Bool {
    guard let renderer, renderer.isAnimated else { return false }
    return player?.allowsMotion == false || (shownFrame == nil && !viewers.values.contains(where: \.isPlaying))
  }

  func advance(by interval: TimeInterval) {
    guard let renderer, wantsFrames else { return }
    time += interval
    if renderer.duration > 0 { time.formTruncatingRemainder(dividingBy: renderer.duration) }
    drawIfNeeded()
  }

  func drawIfNeeded() {
    guard let renderer, !isDrawing else { return }
    let isStill = needsStill
    let frame = isStill ? stillFrame : renderer.frame(at: time)
    guard frame == nil || frame != shownFrame else { return }
    isDrawing = true
    Task {
      if let frame {
        show(await renderer.draw(frame), frame: frame)
      } else {
        let still = await renderer.drawStill()
        stillFrame = still.frame
        show(still.surface, frame: still.frame)
      }
      // It moves on from the picture it was holding.
      if isStill, let shownFrame { time = renderer.start(of: shownFrame) }
      isDrawing = false
      // The clock draws the next frame, but nothing else does if motion was turned off meanwhile.
      if needsStill { drawIfNeeded() }
    }
  }

  private func show(_ surface: IOSurface?, frame: Int) {
    shownFrame = frame
    guard let surface else { return }
    self.surface = surface
    for viewer in viewers.values { viewer.layer?.show(surface) }
  }
}

/// Keeps every sticker on screen moving on one clock, and holds them still when the person or the
/// system asks for that.
@MainActor
public final class StickerPlayer {
  public static let shared = StickerPlayer()

  private var playbacks: [StickerPlaybackKey: StickerPlayback] = [:]
  /// The last picture of stickers that left the screen, so they are there at once when they return.
  private let pictures = NSCache<NSString, IOSurface>()
  private lazy var clock = StickerClock { [weak self] in self?.advance(by: $0) }
  private let conditions = StickerPlaybackConditions()

  init() {
    pictures.totalCostLimit = 24 << 20
    conditions.onChange = { [weak self] in
      guard let self else { return }
      updateClock()
      if !allowsMotion { playbacks.values.forEach { $0.drawIfNeeded() } }
    }
  }

  /// False while Reduce Motion or Low Power Mode is on, or animated images are turned off.
  public var allowsMotion: Bool { conditions.allowsMotion }

  func attach(_ layer: StickerLayer, to asset: StickerAsset, side: Int, isPlaying: Bool) {
    let key = StickerPlaybackKey(id: asset.id, side: side)
    let playback = playbacks[key] ?? StickerPlayback(
      key: key, asset: asset, surface: pictures.object(forKey: Self.name(key)), player: self
    )
    playbacks[key] = playback
    playback.add(layer, isPlaying: isPlaying)
    updateClock()
  }

  func detach(_ layer: StickerLayer, from key: StickerPlaybackKey) {
    guard let playback = playbacks[key] else { return }
    playback.remove(layer)
    updateClock()
    guard playback.isEmpty else { return }
    // A row rebuilt around its sticker shows it again right away, and it should move on from where it was.
    Task { retire(playback) }
  }

  private func retire(_ playback: StickerPlayback) {
    guard playback.isEmpty, playbacks[playback.key] === playback else { return }
    playback.stop()
    if let surface = playback.surface {
      pictures.setObject(surface, forKey: Self.name(playback.key), cost: surface.allocationSize)
    }
    playbacks[playback.key] = nil
    updateClock()
  }

  func setPlaying(_ isPlaying: Bool, for layer: StickerLayer, key: StickerPlaybackKey) {
    playbacks[key]?.setPlaying(isPlaying, for: layer)
    updateClock()
  }

  private static func name(_ key: StickerPlaybackKey) -> NSString { "\(key.id)/\(key.side)" as NSString }

  private func advance(by interval: TimeInterval) {
    var isNeeded = false
    for playback in playbacks.values where playback.wantsFrames {
      isNeeded = true
      playback.advance(by: interval)
    }
    if !isNeeded { clock.stop() }
  }

  fileprivate func updateClock() {
    if conditions.allowsMotion, playbacks.values.contains(where: \.wantsFrames) { clock.start() } else { clock.stop() }
  }
}
