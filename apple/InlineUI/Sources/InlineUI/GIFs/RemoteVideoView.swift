import Combine
import Foundation
import InlineKit
import InlineProtocol

#if os(macOS)
import AppKit
#else
import UIKit
#endif

/// A message's video that is on another site.
///
/// The site learns the device's address when it is asked for the video, so it is loaded without asking only from
/// KLIPY, while the user has that on. Until the user chooses to load another, this says where the video is from.
@MainActor
public final class RemoteVideoView: GifPlatformView {
  public enum State: Equatable {
    /// Not loaded, and not asked for.
    case waiting
    case loading
    case failed
    case shown(URL)
  }

  public private(set) var state = State.waiting { didSet { if state != oldValue { stateChanged() } } }

  /// Off while the message's row is kept for reuse.
  public var playsWhenVisible: Bool {
    get { video.playsWhenVisible }
    set { video.playsWhenVisible = newValue }
  }

  private let video = LoopingVideoView(frame: .zero)
  private let badge = RemoteVideoBadge()
  private var remote: RemoteVideo?
  private var loading: Task<Void, Never>?
  /// Whether `loading` began without the user asking for this one.
  private var isAutomatic = false
  private var changes: [AnyCancellable] = []

  override public init(frame: CGRect) {
    super.init(frame: frame)
    #if os(macOS)
    wantsLayer = true
    setAccessibilityElement(true)
    setAccessibilityRole(.image)
    #else
    isUserInteractionEnabled = false
    #endif
    addSubview(video)
    addSubview(badge)
    video.onFileGone = { [weak self] in
      self?.state = .waiting
      self?.start()
    }
    NotificationCenter.default.publisher(for: KlipyPreferences.didChange)
      .receive(on: DispatchQueue.main)
      .sink { [weak self] _ in MainActor.assumeIsolated { self?.preferenceChanged() } }
      .store(in: &changes)
    // One that failed while the device was offline.
    Api.realtime.stateObject.connectionStatePublisher
      .receive(on: DispatchQueue.main)
      .sink { [weak self] connection in
        guard case .connected = connection else { return }
        MainActor.assumeIsolated { if self?.state == .failed { self?.start() } }
      }
      .store(in: &changes)
  }

  @available(*, unavailable)
  required init?(coder _: NSCoder) { fatalError() }

  isolated deinit { loading?.cancel() }

  public func show(_ remote: RemoteVideo?) {
    guard remote != self.remote else { return }
    loading?.cancel()
    loading = nil
    self.remote = remote
    video.show(nil)
    video.still = nil
    state = .waiting
    badge.text = remote.map(Self.name(of:)) ?? ""
    #if os(macOS)
    setAccessibilityLabel(remote.map(Self.spokenName(of:)))
    #endif
    start()
    stateChanged()
  }

  /// Loads this one, whatever the user chose for the site, and gives `open` its file.
  public func load(open: ((URL) -> Void)? = nil) {
    isAutomatic = false
    guard let remote, loading == nil else { return }
    if case let .shown(file) = state, file.usedCacheFile != nil { return }
    state = .loading
    loading = Task { [weak self] in
      if remote.hasStillURL, let still = try? await RemoteMediaFiles.file(remote.stillURL),
         let image = await VideoStills.still(of: still), !Task.isCancelled
      {
        self?.video.still = image
        self?.stateChanged()
      }
      guard !Task.isCancelled else { return }
      let file = try? await RemoteMediaFiles.file(remote.url)
      guard !Task.isCancelled, let self else { return }
      loading = nil
      if let file { video.show(file) }
      state = file.map { .shown($0) } ?? .failed
      if let file { open?(file) }
    }
  }

  /// What needs no asking: a file that is here, or a site the user lets this device load from.
  private func start() {
    guard let remote else { return }
    if case .shown = state { return }
    if let file = RemoteMediaFiles.cached(remote.url) {
      if remote.hasStillURL, let still = RemoteMediaFiles.cached(remote.stillURL) { video.still = VideoStills.cached(still) }
      video.show(file)
      state = .shown(file)
    } else if remote.loadsByItself, loading == nil {
      load()
      isAutomatic = true
    }
  }

  private func preferenceChanged() {
    if isAutomatic, loading != nil, remote?.loadsByItself == false {
      loading?.cancel()
      loading = nil
      state = .waiting
    }
    start()
  }

  private func stateChanged() {
    switch state {
    case .waiting: badge.show(symbol: "arrow.down", isBusy: false, saysName: true)
    case .loading: badge.show(symbol: nil, isBusy: video.still == nil, saysName: false)
    case .failed: badge.show(symbol: "arrow.clockwise", isBusy: false, saysName: true)
    case .shown: badge.show(symbol: nil, isBusy: false, saysName: false)
    }
    setNeedsPlacing()
  }

  /// "GIF from KLIPY"
  public static func name(of remote: RemoteVideo) -> String {
    let site = remote.provider == KlipyPreferences.provider ? "KLIPY" : URL(string: remote.url)?.host() ?? remote.provider
    return remote.isAnimated ? String(localized: "GIF from \(site)") : String(localized: "Video from \(site)")
  }

  /// "GIF from KLIPY, Happy Birthday"
  public static func spokenName(of remote: RemoteVideo) -> String {
    remote.title.isEmpty ? name(of: remote) : "\(name(of: remote)), \(remote.title)"
  }

  private func place() {
    video.frame = bounds
    badge.place(in: bounds)
  }

  #if os(macOS)
  override public var isFlipped: Bool { true }
  override public func hitTest(_: NSPoint) -> NSView? { nil }

  override public func setFrameSize(_ size: NSSize) {
    super.setFrameSize(size)
    place()
  }

  override public func layout() {
    super.layout()
    place()
  }

  private func setNeedsPlacing() { needsLayout = true }
  #else
  override public func layoutSubviews() {
    super.layoutSubviews()
    place()
  }

  private func setNeedsPlacing() { setNeedsLayout() }
  #endif
}

extension RemoteVideo {
  /// Whether the user lets this device load from its site without asking each time.
  var loadsByItself: Bool { provider == KlipyPreferences.provider && KlipyPreferences.isOn() }
}

/// The round mark and the words over a video that isn't there yet, like the ones over a video to download.
@MainActor
private final class RemoteVideoBadge: GifPlatformView {
  private static let side: CGFloat = 44

  var text = "" {
    didSet {
      #if os(macOS)
      label.stringValue = text
      #else
      label.text = text
      #endif
    }
  }

  private let circle = GifPlatformView()
  private let pill = GifPlatformView()
  #if os(macOS)
  private let icon = NSImageView()
  private let spinner = NSProgressIndicator()
  private let label = NSTextField(labelWithString: "")
  #else
  private let icon = UIImageView()
  private let spinner = UIActivityIndicatorView(style: .medium)
  private let label = UILabel()
  #endif

  init() {
    super.init(frame: .zero)
    for (view, radius) in [(circle, Self.side / 2), (pill, 10)] {
      #if os(macOS)
      view.wantsLayer = true
      view.layer?.backgroundColor = NSColor.black.withAlphaComponent(0.5).cgColor
      view.layer?.cornerRadius = radius
      #else
      view.backgroundColor = .black.withAlphaComponent(0.5)
      view.layer.cornerRadius = radius
      #endif
      addSubview(view)
    }
    label.font = .systemFont(ofSize: 11, weight: .semibold)
    label.textColor = .white
    label.lineBreakMode = .byTruncatingTail
    #if os(macOS)
    icon.contentTintColor = .white
    spinner.style = .spinning
    spinner.controlSize = .small
    spinner.isDisplayedWhenStopped = false
    spinner.appearance = NSAppearance(named: .darkAqua)
    #else
    icon.tintColor = .white
    icon.contentMode = .center
    spinner.color = .white
    #endif
    circle.addSubview(icon)
    circle.addSubview(spinner)
    pill.addSubview(label)
  }

  @available(*, unavailable)
  required init?(coder _: NSCoder) { fatalError() }

  func show(symbol: String?, isBusy: Bool, saysName: Bool) {
    circle.isHidden = symbol == nil && !isBusy
    pill.isHidden = !saysName
    icon.isHidden = symbol == nil
    #if os(macOS)
    icon.image = symbol.flatMap { NSImage(systemSymbolName: $0, accessibilityDescription: nil) }?
      .withSymbolConfiguration(.init(pointSize: 18, weight: .semibold))
    if isBusy { spinner.startAnimation(nil) } else { spinner.stopAnimation(nil) }
    #else
    icon.image = symbol.flatMap {
      UIImage(systemName: $0, withConfiguration: UIImage.SymbolConfiguration(pointSize: 18, weight: .semibold))
    }
    if isBusy { spinner.startAnimating() } else { spinner.stopAnimating() }
    #endif
  }

  func place(in bounds: CGRect) {
    frame = bounds
    let side = Self.side
    #if os(macOS)
    let words = label.fittingSize
    #else
    let words = label.sizeThatFits(bounds.size)
    #endif
    let pillWidth = min(ceil(words.width) + 16, bounds.width - 16)
    // A picture too low for both keeps the mark.
    let fits = bounds.height >= side + 8 + 20 + 16 && pillWidth > 40
    let height = side + (fits && !pill.isHidden ? 28 : 0)
    let top = (bounds.height - height) / 2
    circle.frame = CGRect(x: (bounds.width - side) / 2, y: top, width: side, height: side).integral
    icon.frame = circle.bounds
    spinner.frame = CGRect(x: (side - 20) / 2, y: (side - 20) / 2, width: 20, height: 20)
    pill.frame = fits
      ? CGRect(x: (bounds.width - pillWidth) / 2, y: top + side + 8, width: pillWidth, height: 20).integral : .zero
    label.frame = CGRect(x: 8, y: (20 - words.height) / 2, width: max(0, pillWidth - 16), height: words.height)
  }

  #if os(macOS)
  override var isFlipped: Bool { true }
  #endif
}

/// Asks before this device gets something from a site the user turned off.
@MainActor
public enum RemoteVideoConsent {
  public static let klipyExplanation = String(
    localized: "KLIPY sees this device’s IP address, the words you search for, and the GIFs you load and send. It isn’t told who you are."
  )

  /// After a click on a video that is waiting. `load` runs when the user agrees.
  #if os(macOS)
  public static func ask(for remote: RemoteVideo, over window: NSWindow?, load: @escaping () -> Void) {
    guard let window, !remote.loadsByItself, remote.provider == KlipyPreferences.provider else { return load() }
    let alert = NSAlert()
    alert.messageText = String(localized: "Load GIFs from KLIPY?")
    alert.informativeText = klipyExplanation
    alert.addButton(withTitle: String(localized: "Always Load"))
    alert.addButton(withTitle: String(localized: "Load This GIF"))
    alert.addButton(withTitle: String(localized: "Cancel"))
    alert.beginSheetModal(for: window) { answer in
      switch answer {
      case .alertFirstButtonReturn:
        KlipyPreferences.setOn(true)
        load()
      case .alertSecondButtonReturn: load()
      default: break
      }
    }
  }
  #else
  public static func ask(for remote: RemoteVideo, over presenter: UIViewController?, load: @escaping () -> Void) {
    guard let presenter, !remote.loadsByItself, remote.provider == KlipyPreferences.provider else { return load() }
    let alert = UIAlertController(
      title: String(localized: "Load GIFs from KLIPY?"), message: klipyExplanation, preferredStyle: .alert
    )
    let always = UIAlertAction(title: String(localized: "Always Load"), style: .default) { _ in
      KlipyPreferences.setOn(true)
      load()
    }
    alert.addAction(always)
    alert.addAction(UIAlertAction(title: String(localized: "Load This GIF"), style: .default) { _ in load() })
    alert.addAction(UIAlertAction(title: String(localized: "Cancel"), style: .cancel))
    alert.preferredAction = always
    presenter.present(alert, animated: true)
  }
  #endif
}
