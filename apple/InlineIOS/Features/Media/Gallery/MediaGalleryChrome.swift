import AVKit
import InlineKit
import Nuke
import UIKit

enum MediaGalleryChromeStyle {
  /// Interactive Liquid Glass on iOS 26, a gray capsule before it.
  static func glassConfiguration() -> UIButton.Configuration {
    var configuration: UIButton.Configuration
    if #available(iOS 26.0, *) {
      configuration = .glass()
    } else {
      configuration = .gray()
    }
    configuration.baseForegroundColor = .label
    configuration.cornerStyle = .capsule
    return configuration
  }

  static func iconButton(_ systemName: String, label: String, pointSize: CGFloat = 17) -> UIButton {
    var configuration = glassConfiguration()
    configuration.image = UIImage(
      systemName: systemName,
      withConfiguration: UIImage.SymbolConfiguration(pointSize: pointSize, weight: .medium)
    )
    configuration.contentInsets = .zero
    let button = UIButton(configuration: configuration)
    button.accessibilityLabel = label
    button.isPointerInteractionEnabled = true
    button.translatesAutoresizingMaskIntoConstraints = false
    NSLayoutConstraint.activate([
      button.widthAnchor.constraint(equalToConstant: 44),
      button.heightAnchor.constraint(equalToConstant: 44),
    ])
    return button
  }

  /// Cross-fades what the views draw next, so text that changes as pages turn doesn't pop.
  static func fadeContents(of views: [UIView]) {
    for view in views where view.window != nil {
      let fade = CATransition()
      fade.type = .fade
      fade.duration = 0.16
      fade.timingFunction = CAMediaTimingFunction(name: .easeOut)
      view.layer.add(fade, forKey: "contentsFade")
    }
  }

  /// A non-interactive glass panel for text that sits over the photo.
  static func glassPanel(cornerRadius: CGFloat) -> UIVisualEffectView {
    let panel: UIVisualEffectView
    if #available(iOS 26.0, *) {
      panel = UIVisualEffectView(effect: UIGlassEffect(style: .regular))
    } else {
      panel = UIVisualEffectView(effect: UIBlurEffect(style: .systemMaterial))
    }
    panel.layer.cornerRadius = cornerRadius
    panel.layer.cornerCurve = .continuous
    panel.clipsToBounds = true
    panel.translatesAutoresizingMaskIntoConstraints = false
    return panel
  }
}

/// The download ring over a page that is still loading: a dark disc with the chat bubble's white
/// progress ring. It fills as bytes arrive and spins a short arc while the size is unknown.
final class MediaGalleryDownloadRing: UIView {
  static let diameter: CGFloat = 52
  private let ring = CircularProgressHostingView()
  private(set) var isShowing = false

  override init(frame: CGRect) {
    super.init(frame: frame)
    isUserInteractionEnabled = false
    backgroundColor = UIColor.black.withAlphaComponent(0.45)
    layer.cornerRadius = Self.diameter / 2
    layer.cornerCurve = .circular
    addSubview(ring)
    alpha = 0
    isHidden = true
  }

  @available(*, unavailable)
  required init?(coder: NSCoder) {
    fatalError("init(coder:) has not been implemented")
  }

  override func layoutSubviews() {
    super.layoutSubviews()
    ring.frame = bounds.insetBy(dx: 6, dy: 6)
  }

  func setProgress(_ fraction: Double) {
    guard isShowing else { return }
    ring.setProgress(fraction)
  }

  func show() {
    guard !isShowing else { return }
    isShowing = true
    ring.setProgress(0)
    isHidden = false
    UIView.animate(withDuration: 0.15, delay: 0, options: [.beginFromCurrentState]) { self.alpha = 1 }
  }

  /// Fades out; a finished download fills the ring first.
  func hide(filled: Bool) {
    guard isShowing else { return }
    if filled { ring.setProgress(1) }
    isShowing = false
    UIView.animate(withDuration: 0.2, delay: filled ? 0.1 : 0, options: [.beginFromCurrentState]) {
      self.alpha = 0
    } completion: { _ in
      if !self.isShowing { self.isHidden = true }
    }
  }

  func reset() {
    isShowing = false
    layer.removeAllAnimations()
    alpha = 0
    isHidden = true
  }
}

/// A glass capsule with an icon and a line of text, for save, copy and download status.
final class MediaGalleryToastView: UIView {
  private let panel = MediaGalleryChromeStyle.glassPanel(cornerRadius: 20)
  private let iconView = UIImageView()
  private let label = UILabel()

  init() {
    super.init(frame: .zero)
    isUserInteractionEnabled = false
    iconView.tintColor = .label
    iconView.contentMode = .scaleAspectFit
    iconView.preferredSymbolConfiguration = UIImage.SymbolConfiguration(pointSize: 14, weight: .semibold)
    iconView.setContentHuggingPriority(.required, for: .horizontal)
    label.font = .systemFont(ofSize: 14, weight: .medium)
    label.textColor = .label
    label.lineBreakMode = .byTruncatingTail

    let stack = UIStackView(arrangedSubviews: [iconView, label])
    stack.spacing = 8
    stack.alignment = .center
    stack.translatesAutoresizingMaskIntoConstraints = false
    addSubview(panel)
    panel.contentView.addSubview(stack)
    NSLayoutConstraint.activate([
      panel.topAnchor.constraint(equalTo: topAnchor),
      panel.bottomAnchor.constraint(equalTo: bottomAnchor),
      panel.leadingAnchor.constraint(equalTo: leadingAnchor),
      panel.trailingAnchor.constraint(equalTo: trailingAnchor),
      stack.centerYAnchor.constraint(equalTo: panel.contentView.centerYAnchor),
      stack.leadingAnchor.constraint(equalTo: panel.contentView.leadingAnchor, constant: 16),
      stack.trailingAnchor.constraint(equalTo: panel.contentView.trailingAnchor, constant: -18),
      heightAnchor.constraint(equalToConstant: 40),
    ])
  }

  @available(*, unavailable)
  required init?(coder: NSCoder) {
    fatalError("init(coder:) has not been implemented")
  }

  func update(text: String, systemImage: String) {
    iconView.image = UIImage(systemName: systemImage)
    label.text = text
    accessibilityLabel = text
    UIAccessibility.post(notification: .announcement, argument: text)
  }
}

/// Bars let taps on their empty areas reach the photo, so a tap anywhere toggles the chrome.
class MediaGalleryPassthroughView: UIView {
  override func hitTest(_ point: CGPoint, with event: UIEvent?) -> UIView? {
    guard let hit = super.hitTest(point, with: event) else { return nil }
    var view: UIView? = hit
    while let current = view, current !== self {
      if current is UIControl || current is UIVisualEffectView || current is UICollectionView {
        return hit
      }
      view = current.superview
    }
    return nil
  }
}

// MARK: - Top bar

/// Close, sender and date, and the actions menu.
final class MediaGalleryTopBar: MediaGalleryPassthroughView {
  let closeButton = MediaGalleryChromeStyle.iconButton("chevron.backward", label: String(localized: "Close"))
  let menuButton = MediaGalleryChromeStyle.iconButton("ellipsis", label: String(localized: "More"))
  private let titlePanel = MediaGalleryChromeStyle.glassPanel(cornerRadius: 22)
  private let titleLabel = UILabel()
  private let subtitleLabel = UILabel()

  init() {
    super.init(frame: .zero)
    translatesAutoresizingMaskIntoConstraints = false

    titleLabel.font = .systemFont(ofSize: 15, weight: .semibold)
    titleLabel.textColor = .label
    titleLabel.textAlignment = .center
    subtitleLabel.font = .systemFont(ofSize: 12)
    subtitleLabel.textColor = .secondaryLabel
    subtitleLabel.textAlignment = .center

    let titles = UIStackView(arrangedSubviews: [titleLabel, subtitleLabel])
    titles.axis = .vertical
    titles.alignment = .center
    titles.spacing = 0
    titles.translatesAutoresizingMaskIntoConstraints = false
    titlePanel.contentView.addSubview(titles)

    menuButton.showsMenuAsPrimaryAction = true
    addSubview(closeButton)
    addSubview(titlePanel)
    addSubview(menuButton)

    NSLayoutConstraint.activate([
      closeButton.leadingAnchor.constraint(equalTo: safeAreaLayoutGuide.leadingAnchor, constant: 16),
      closeButton.topAnchor.constraint(equalTo: safeAreaLayoutGuide.topAnchor, constant: 6),
      menuButton.trailingAnchor.constraint(equalTo: safeAreaLayoutGuide.trailingAnchor, constant: -16),
      menuButton.centerYAnchor.constraint(equalTo: closeButton.centerYAnchor),

      titlePanel.centerXAnchor.constraint(equalTo: centerXAnchor),
      titlePanel.centerYAnchor.constraint(equalTo: closeButton.centerYAnchor),
      titlePanel.heightAnchor.constraint(equalToConstant: 44),
      titlePanel.leadingAnchor.constraint(greaterThanOrEqualTo: closeButton.trailingAnchor, constant: 10),
      titlePanel.trailingAnchor.constraint(lessThanOrEqualTo: menuButton.leadingAnchor, constant: -10),

      titles.centerYAnchor.constraint(equalTo: titlePanel.contentView.centerYAnchor),
      titles.leadingAnchor.constraint(equalTo: titlePanel.contentView.leadingAnchor, constant: 18),
      titles.trailingAnchor.constraint(equalTo: titlePanel.contentView.trailingAnchor, constant: -18),

      bottomAnchor.constraint(equalTo: closeButton.bottomAnchor, constant: 8),
    ])
  }

  @available(*, unavailable)
  required init?(coder: NSCoder) {
    fatalError("init(coder:) has not been implemented")
  }

  func update(title: String?, subtitle: String?, animated: Bool = false) {
    if animated, title != titleLabel.text || subtitle != subtitleLabel.text {
      MediaGalleryChromeStyle.fadeContents(of: [titleLabel, subtitleLabel])
    }
    titleLabel.text = title
    titleLabel.isHidden = title == nil
    subtitleLabel.text = subtitle
    subtitleLabel.isHidden = subtitle == nil
    titlePanel.isHidden = title == nil && subtitle == nil
  }
}

// MARK: - Bottom bar

/// From the bottom up: share with the position counter, the thumbnail strip, video controls, and
/// the caption. Everything else lives in the top menu.
///
/// The rows every page has sit at the bottom and never move as pages turn. The ones only some
/// pages have fade in above them, so going from a photo to a video leaves the strip in place.
final class MediaGalleryBottomBar: MediaGalleryPassthroughView {
  let strip = MediaGalleryThumbnailStrip()
  let videoControls = MediaGalleryVideoControls()
  let shareButton = MediaGalleryChromeStyle.iconButton("square.and.arrow.up", label: String(localized: "Share"))

  private let captionPanel = MediaGalleryChromeStyle.glassPanel(cornerRadius: 18)
  private let captionScroll = UIScrollView()
  private let captionLabel = UILabel()
  private let counterPanel = MediaGalleryChromeStyle.glassPanel(cornerRadius: 16)
  private let counterLabel = UILabel()
  private let captionRow = UIView()
  private var captionHeight: NSLayoutConstraint!
  private var captionBottom: NSLayoutConstraint!
  private var controlsBottom: NSLayoutConstraint!
  private var isCaptionExpanded = false
  private var showsCaption = false
  private var showsControls = false
  private var showsStrip = false
  /// The strip keeps its place while the gallery is still finding out what surrounds the item.
  private var reservesStrip = false

  private static let rowSpacing: CGFloat = 10
  private static let controlsHeight: CGFloat = 48

  init() {
    super.init(frame: .zero)
    translatesAutoresizingMaskIntoConstraints = false

    captionLabel.font = .systemFont(ofSize: 15)
    captionLabel.textColor = .label
    captionLabel.numberOfLines = 3
    captionLabel.translatesAutoresizingMaskIntoConstraints = false
    captionScroll.showsVerticalScrollIndicator = false
    captionScroll.translatesAutoresizingMaskIntoConstraints = false
    captionScroll.addSubview(captionLabel)
    captionPanel.contentView.addSubview(captionScroll)
    captionPanel.addGestureRecognizer(UITapGestureRecognizer(target: self, action: #selector(toggleCaption)))
    captionRow.translatesAutoresizingMaskIntoConstraints = false
    captionRow.addSubview(captionPanel)

    counterLabel.font = .monospacedDigitSystemFont(ofSize: 14, weight: .semibold)
    counterLabel.textColor = .label
    counterLabel.textAlignment = .center
    counterLabel.translatesAutoresizingMaskIntoConstraints = false
    counterPanel.contentView.addSubview(counterLabel)

    let actions = UIView()
    actions.translatesAutoresizingMaskIntoConstraints = false
    actions.addSubview(shareButton)
    actions.addSubview(counterPanel)

    let rows = [captionRow, videoControls, strip, actions]
    for row in rows {
      addSubview(row)
      NSLayoutConstraint.activate([
        row.leadingAnchor.constraint(equalTo: safeAreaLayoutGuide.leadingAnchor),
        row.trailingAnchor.constraint(equalTo: safeAreaLayoutGuide.trailingAnchor),
      ])
    }
    for row in [captionRow, videoControls, strip] { row.alpha = 0 }
    counterPanel.alpha = 0

    captionHeight = captionScroll.heightAnchor.constraint(equalToConstant: 0)
    captionBottom = captionRow.bottomAnchor.constraint(equalTo: actions.topAnchor)
    controlsBottom = videoControls.bottomAnchor.constraint(equalTo: actions.topAnchor)
    NSLayoutConstraint.activate([
      captionRow.topAnchor.constraint(equalTo: topAnchor, constant: 8),
      captionBottom,
      controlsBottom,
      strip.bottomAnchor.constraint(equalTo: actions.topAnchor, constant: -Self.rowSpacing),
      actions.bottomAnchor.constraint(equalTo: safeAreaLayoutGuide.bottomAnchor, constant: -4),

      captionPanel.topAnchor.constraint(equalTo: captionRow.topAnchor),
      captionPanel.bottomAnchor.constraint(equalTo: captionRow.bottomAnchor),
      captionPanel.leadingAnchor.constraint(equalTo: captionRow.leadingAnchor, constant: 16),
      captionPanel.trailingAnchor.constraint(equalTo: captionRow.trailingAnchor, constant: -16),
      captionScroll.topAnchor.constraint(equalTo: captionPanel.contentView.topAnchor, constant: 10),
      captionScroll.bottomAnchor.constraint(equalTo: captionPanel.contentView.bottomAnchor, constant: -10),
      captionScroll.leadingAnchor.constraint(equalTo: captionPanel.contentView.leadingAnchor, constant: 14),
      captionScroll.trailingAnchor.constraint(equalTo: captionPanel.contentView.trailingAnchor, constant: -14),
      captionLabel.topAnchor.constraint(equalTo: captionScroll.contentLayoutGuide.topAnchor),
      captionLabel.bottomAnchor.constraint(equalTo: captionScroll.contentLayoutGuide.bottomAnchor),
      captionLabel.leadingAnchor.constraint(equalTo: captionScroll.frameLayoutGuide.leadingAnchor),
      captionLabel.trailingAnchor.constraint(equalTo: captionScroll.frameLayoutGuide.trailingAnchor),
      captionHeight,

      strip.heightAnchor.constraint(equalToConstant: MediaGalleryThumbnailStrip.height),
      videoControls.heightAnchor.constraint(equalToConstant: Self.controlsHeight),

      actions.heightAnchor.constraint(equalToConstant: 44),
      shareButton.leadingAnchor.constraint(equalTo: actions.leadingAnchor, constant: 16),
      shareButton.centerYAnchor.constraint(equalTo: actions.centerYAnchor),
      counterPanel.centerXAnchor.constraint(equalTo: actions.centerXAnchor),
      counterPanel.centerYAnchor.constraint(equalTo: actions.centerYAnchor),
      counterPanel.heightAnchor.constraint(equalToConstant: 32),
      counterLabel.centerYAnchor.constraint(equalTo: counterPanel.contentView.centerYAnchor),
      counterLabel.leadingAnchor.constraint(equalTo: counterPanel.contentView.leadingAnchor, constant: 12),
      counterLabel.trailingAnchor.constraint(equalTo: counterPanel.contentView.trailingAnchor, constant: -12),
    ])
  }

  @available(*, unavailable)
  required init?(coder: NSCoder) {
    fatalError("init(coder:) has not been implemented")
  }

  func update(caption: String?, counter: String?, isVideo: Bool, animated: Bool = false) {
    let caption = caption?.trimmingCharacters(in: .whitespacesAndNewlines)
    if animated {
      var changed: [UIView] = []
      if caption != captionLabel.text { changed.append(captionLabel) }
      if counter != counterLabel.text { changed.append(counterLabel) }
      MediaGalleryChromeStyle.fadeContents(of: changed)
    }
    let hasCaption = caption?.isEmpty == false
    // A caption on its way out keeps its text, so it fades instead of shrinking. The same caption
    // again, from a refresh in the background, leaves an expanded one open.
    if hasCaption, caption != captionLabel.text {
      captionLabel.text = caption
      isCaptionExpanded = false
      captionLabel.numberOfLines = 3
    }
    if let counter { counterLabel.text = counter }
    let hasCounter = counter != nil
    if counterPanel.alpha != (hasCounter ? 1 : 0) {
      UIView.animate(withDuration: window == nil ? 0 : 0.2, delay: 0, options: [.beginFromCurrentState]) {
        self.counterPanel.alpha = hasCounter ? 1 : 0
      }
    }
    setRows(caption: hasCaption, controls: isVideo, animated: animated)
  }

  /// The strip shows once the gallery has more than one item, which for a chat is usually just
  /// after the open lands. `reserved` holds its place until then, so the rows above don't move.
  func setStripVisible(_ visible: Bool, reserved: Bool, animated: Bool) {
    guard showsStrip != visible || reservesStrip != reserved else { return }
    showsStrip = visible
    reservesStrip = reserved
    setRows(caption: showsCaption, controls: showsControls, animated: animated)
  }

  private func setRows(caption: Bool, controls: Bool, animated: Bool) {
    let captionWasShowing = showsCaption
    let controlsWereShowing = showsControls
    showsCaption = caption
    showsControls = controls

    let aboveStrip = -Self.rowSpacing - (showsStrip || reservesStrip ? MediaGalleryThumbnailStrip.height + Self.rowSpacing : 0)
    let aboveControls = aboveStrip - (controls ? Self.controlsHeight + Self.rowSpacing : 0)
    let place = {
      // A row that is leaving fades where it is.
      if controls { self.controlsBottom.constant = aboveStrip }
      if caption { self.captionBottom.constant = aboveControls }
      self.setNeedsLayout()
    }
    let fade = {
      self.captionRow.alpha = caption ? 1 : 0
      self.videoControls.alpha = controls ? 1 : 0
      self.strip.alpha = self.showsStrip ? 1 : 0
    }
    guard animated, window != nil else {
      place()
      fade()
      return
    }
    // A row that wasn't on screen takes its place before it fades in; one that was slides there.
    let slides = (caption && captionWasShowing) || (controls && controlsWereShowing)
    if !slides {
      UIView.performWithoutAnimation {
        place()
        self.superview?.layoutIfNeeded()
      }
    }
    UIView.animate(withDuration: 0.22, delay: 0, options: [.beginFromCurrentState, .allowUserInteraction]) {
      if slides {
        place()
        self.superview?.layoutIfNeeded()
      }
      fade()
    }
  }

  override func layoutSubviews() {
    super.layoutSubviews()
    let width = max(0, captionScroll.bounds.width)
    let fitting = captionLabel.sizeThatFits(CGSize(width: width, height: .greatestFiniteMagnitude)).height
    let limit = isCaptionExpanded ? (window?.bounds.height ?? 800) * 0.3 : fitting
    let height = min(fitting, limit)
    if captionHeight.constant != height {
      captionHeight.constant = height
    }
  }

  @objc private func toggleCaption() {
    isCaptionExpanded.toggle()
    captionLabel.numberOfLines = isCaptionExpanded ? 0 : 3
    captionScroll.setContentOffset(.zero, animated: false)
    UIView.animate(withDuration: 0.25) {
      self.setNeedsLayout()
      self.superview?.layoutIfNeeded()
    }
  }
}

// MARK: - Video controls

/// Play or pause, elapsed time, a seek slider, duration, mute, and Picture in Picture, on a glass
/// capsule. A frame preview can show above the slider's thumb.
final class MediaGalleryVideoControls: UIView {
  let playButton = UIButton(type: .system)
  let muteButton = UIButton(type: .system)
  let pictureInPictureButton = UIButton(type: .system)
  let slider = UISlider()
  private let panel = MediaGalleryChromeStyle.glassPanel(cornerRadius: 24)
  private let scrubPreview = MediaGalleryScrubPreviewView()
  private let elapsedLabel = UILabel()
  private let durationLabel = UILabel()
  private(set) var isScrubbing = false
  private var duration: Double = 0
  private var showsPause: Bool?
  private var displayLink: CADisplayLink?
  /// From iOS 26 the slider's thumb trails the finger and keeps moving after it lifts. The scrub
  /// lasts until the thumb has stopped, so the video lands where the finger let go.
  private var settleLink: CADisplayLink?
  private var framesSinceThumbMoved = 0
  private var isSettling: Bool { settleLink != nil }

  /// The playhead in seconds. The player reports a few times a second; while it plays, the thumb
  /// reads this on every frame so it glides instead of stepping.
  var playhead: (() -> Double)?
  /// Seeks to a fraction of the video. `exact` is false while the thumb is still moving.
  var onSeek: ((_ fraction: Double, _ exact: Bool) -> Void)?
  var onScrubChange: ((Bool) -> Void)?

  init() {
    super.init(frame: .zero)
    translatesAutoresizingMaskIntoConstraints = false
    for label in [elapsedLabel, durationLabel] {
      label.font = .monospacedDigitSystemFont(ofSize: 12, weight: .medium)
      label.textColor = .secondaryLabel
      label.text = "0:00"
      label.setContentHuggingPriority(.required, for: .horizontal)
    }
    playButton.tintColor = .label
    playButton.setContentHuggingPriority(.required, for: .horizontal)
    muteButton.tintColor = .label
    muteButton.setContentHuggingPriority(.required, for: .horizontal)
    pictureInPictureButton.setImage(AVPictureInPictureController.pictureInPictureButtonStartImage, for: .normal)
    pictureInPictureButton.tintColor = .label
    pictureInPictureButton.setContentHuggingPriority(.required, for: .horizontal)
    pictureInPictureButton.accessibilityLabel = String(localized: "Picture in Picture")
    pictureInPictureButton.isHidden = !VideoPictureInPicture.isSupported
    pictureInPictureButton.isEnabled = false
    slider.minimumTrackTintColor = .label
    slider.maximumTrackTintColor = .tertiaryLabel
    slider.addTarget(self, action: #selector(sliderBegan), for: .touchDown)
    slider.addTarget(self, action: #selector(sliderChanged), for: .valueChanged)
    slider.addTarget(self, action: #selector(sliderEnded), for: [.touchUpInside, .touchUpOutside, .touchCancel])

    let stack = UIStackView(arrangedSubviews: [
      playButton, elapsedLabel, slider, durationLabel, muteButton, pictureInPictureButton,
    ])
    stack.spacing = 10
    stack.alignment = .center
    stack.translatesAutoresizingMaskIntoConstraints = false
    addSubview(panel)
    addSubview(scrubPreview)
    panel.contentView.addSubview(stack)
    NSLayoutConstraint.activate([
      panel.topAnchor.constraint(equalTo: topAnchor),
      panel.bottomAnchor.constraint(equalTo: bottomAnchor),
      panel.leadingAnchor.constraint(equalTo: leadingAnchor, constant: 16),
      panel.trailingAnchor.constraint(equalTo: trailingAnchor, constant: -16),
      stack.leadingAnchor.constraint(equalTo: panel.contentView.leadingAnchor, constant: 14),
      stack.trailingAnchor.constraint(equalTo: panel.contentView.trailingAnchor, constant: -16),
      stack.centerYAnchor.constraint(equalTo: panel.contentView.centerYAnchor),
      playButton.widthAnchor.constraint(equalToConstant: 28),
      muteButton.widthAnchor.constraint(equalToConstant: 28),
      pictureInPictureButton.widthAnchor.constraint(equalToConstant: 28),
    ])
    update(elapsed: 0, duration: 0, isPlaying: false, isMuted: MediaVideoPlayer.prefersMuted)
  }

  @available(*, unavailable)
  required init?(coder: NSCoder) {
    fatalError("init(coder:) has not been implemented")
  }

  func update(elapsed: Double, duration: Double, isPlaying: Bool, isMuted: Bool) {
    self.duration = duration
    durationLabel.text = Self.format(duration)
    showElapsed(elapsed)
    setGliding(isPlaying && isOnScreen)
    if showsPause != isPlaying {
      showsPause = isPlaying
      playButton.setImage(
        UIImage(
          systemName: isPlaying ? "pause.fill" : "play.fill",
          withConfiguration: UIImage.SymbolConfiguration(pointSize: 17, weight: .medium)
        ),
        for: .normal
      )
    }
    playButton.accessibilityLabel = isPlaying ? String(localized: "Pause") : String(localized: "Play")
    let muteSymbol = isMuted ? "speaker.slash.fill" : "speaker.wave.2.fill"
    if muteButton.accessibilityValue != muteSymbol {
      muteButton.setImage(
        UIImage(systemName: muteSymbol, withConfiguration: UIImage.SymbolConfiguration(pointSize: 15, weight: .medium)),
        for: .normal
      )
      muteButton.accessibilityValue = muteSymbol
      muteButton.accessibilityLabel = isMuted ? String(localized: "Unmute") : String(localized: "Mute")
    }
  }

  /// Shows a frame above the thumb for as long as the scrub lasts.
  func showScrubPreview(_ image: UIImage) {
    guard isScrubbing, !isSettling else { return }
    scrubPreview.image = image
    placeScrubPreview()
    scrubPreview.show()
  }

  private func placeScrubPreview() {
    guard let size = scrubPreview.image?.size, size.width > 0, size.height > 0 else { return }
    let limit = MediaGalleryScrubFrames.maximumSize
    let scale = min(limit.width / size.width, limit.height / size.height)
    let fitted = CGSize(width: size.width * scale, height: size.height * scale)
    let track = slider.trackRect(forBounds: slider.bounds)
    let thumb = slider.thumbRect(forBounds: slider.bounds, trackRect: track, value: slider.value)
    let x = slider.convert(CGPoint(x: thumb.midX, y: thumb.midY), to: self).x - fitted.width / 2
    let frame = CGRect(
      x: max(panel.frame.minX, min(x, panel.frame.maxX - fitted.width)), y: -fitted.height - 8,
      width: fitted.width, height: fitted.height
    )
    // The thumb moves inside no animation; neither does the frame that follows it.
    UIView.performWithoutAnimation { scrubPreview.frame = frame }
  }

  private func showElapsed(_ elapsed: Double) {
    // While scrubbing, the label follows the thumb rather than the seek catching up.
    let shown = isScrubbing ? Double(slider.value) * duration : elapsed
    let text = Self.format(shown)
    if elapsedLabel.text != text { elapsedLabel.text = text }
    if !isScrubbing { slider.value = duration > 0 ? Float(elapsed / duration) : 0 }
  }

  private var isOnScreen: Bool {
    window != nil && alpha > 0 && (superview?.alpha ?? 0) > 0
  }

  private func setGliding(_ gliding: Bool) {
    guard gliding != (displayLink != nil) else { return }
    displayLink?.invalidate()
    displayLink = nil
    guard gliding, playhead != nil else { return }
    let link = CADisplayLink(target: self, selector: #selector(glide))
    link.add(to: .main, forMode: .common)
    displayLink = link
  }

  @objc private func glide() {
    guard isOnScreen, let playhead else {
      setGliding(false)
      return
    }
    showElapsed(playhead())
  }

  static func format(_ seconds: Double) -> String {
    let total = max(0, Int(seconds.rounded(.down)))
    let hours = total / 3600
    let minutes = (total % 3600) / 60
    let secs = total % 60
    return hours > 0
      ? String(format: "%d:%02d:%02d", hours, minutes, secs)
      : String(format: "%d:%02d", minutes, secs)
  }

  @objc private func sliderBegan() {
    // Caught again before the thumb stopped: the same scrub goes on.
    if isSettling {
      stopSettling()
      return
    }
    isScrubbing = true
    onScrubChange?(true)
  }

  @objc private func sliderChanged() {
    elapsedLabel.text = Self.format(Double(slider.value) * duration)
    if isSettling {
      framesSinceThumbMoved = 0
      return
    }
    placeScrubPreview()
    onSeek?(Double(slider.value), false)
  }

  @objc private func sliderEnded() {
    guard !isSettling else { return }
    scrubPreview.hide()
    framesSinceThumbMoved = 0
    let link = CADisplayLink(target: self, selector: #selector(settleFrame))
    link.add(to: .main, forMode: .common)
    settleLink = link
  }

  /// Runs on each frame while the thumb settles; three frames without a move end the scrub.
  @objc func settleFrame() {
    framesSinceThumbMoved += 1
    if framesSinceThumbMoved >= 3 { finishScrub() }
  }

  private func stopSettling() {
    settleLink?.invalidate()
    settleLink = nil
  }

  private func finishScrub() {
    stopSettling()
    isScrubbing = false
    onSeek?(Double(slider.value), true)
    onScrubChange?(false)
  }

  override func didMoveToWindow() {
    super.didMoveToWindow()
    guard window == nil else { return }
    // Both display links keep this view alive; they end with the window, and a scrub still
    // settling ends where the thumb is.
    setGliding(false)
    if isSettling { finishScrub() }
  }
}

// MARK: - Thumbnail strip

/// Places the strip's thumbnails. The one at the center widens to its own shape, and the rest make
/// room. The scroll offset alone says where the center is, so a page that is part-way through a
/// swipe is part-way widened here.
private final class MediaGalleryStripLayout: UICollectionViewLayout {
  static let baseWidth: CGFloat = 28
  static let spacing: CGFloat = 2
  static let step = baseWidth + spacing
  /// The extra room on each side of the widened thumbnail.
  private static let margin: CGFloat = 6

  /// 1 widens the centered thumbnail; 0 keeps all of them narrow, while the strip is dragged.
  var expansion: CGFloat = 1
  var widenedWidth: ((Int) -> CGFloat)?

  private var count: Int {
    guard let collectionView, collectionView.numberOfSections > 0 else { return 0 }
    return collectionView.numberOfItems(inSection: 0)
  }

  override var collectionViewContentSize: CGSize {
    guard let collectionView else { return .zero }
    return CGSize(
      width: collectionView.bounds.width + CGFloat(max(0, count - 1)) * Self.step,
      height: collectionView.bounds.height
    )
  }

  override func shouldInvalidateLayout(forBoundsChange newBounds: CGRect) -> Bool {
    true
  }

  override func layoutAttributesForElements(in rect: CGRect) -> [UICollectionViewLayoutAttributes]? {
    guard let collectionView, count > 0 else { return [] }
    let origin = collectionView.bounds.width / 2
    // Widening pushes thumbnails outward by less than three places.
    let first = max(0, Int(((rect.minX - origin) / Self.step).rounded(.down)) - 3)
    let last = min(count - 1, Int(((rect.maxX - origin) / Self.step).rounded(.up)) + 3)
    guard first <= last else { return [] }
    return (first ... last).map(attributes(at:)).filter { $0.frame.intersects(rect) }
  }

  override func layoutAttributesForItem(at indexPath: IndexPath) -> UICollectionViewLayoutAttributes? {
    guard indexPath.item < count else { return nil }
    return attributes(at: indexPath.item)
  }

  private func attributes(at index: Int) -> UICollectionViewLayoutAttributes {
    let bounds = collectionView?.bounds ?? .zero
    let position = min(max(0, bounds.minX / Self.step), CGFloat(max(0, count - 1)))
    let lower = Int(position.rounded(.down))
    let fraction = position - CGFloat(lower)
    let lowerExtra = extraWidth(of: lower, progress: 1 - fraction)
    let upperExtra = extraWidth(of: lower + 1, progress: fraction)
    // The room is shared evenly by both sides, which keeps the centered thumbnail centered.
    let shift: CGFloat = if index < lower {
      -(lowerExtra + upperExtra) / 2
    } else if index == lower {
      -upperExtra / 2
    } else if index == lower + 1 {
      lowerExtra / 2
    } else {
      (lowerExtra + upperExtra) / 2
    }
    let progress = index == lower ? 1 - fraction : index == lower + 1 ? fraction : 0
    let width = Self.baseWidth + growth(of: index, progress: progress)
    let attributes = UICollectionViewLayoutAttributes(forCellWith: IndexPath(item: index, section: 0))
    attributes.frame = CGRect(
      x: bounds.width / 2 + CGFloat(index) * Self.step + shift - width / 2, y: 0,
      width: width, height: bounds.height
    )
    return attributes
  }

  private func growth(of index: Int, progress: CGFloat) -> CGFloat {
    guard progress > 0, index < count, let widenedWidth else { return 0 }
    return max(0, widenedWidth(index) - Self.baseWidth) * progress * expansion
  }

  private func extraWidth(of index: Int, progress: CGFloat) -> CGFloat {
    guard index < count else { return 0 }
    return growth(of: index, progress: progress) + Self.margin * 2 * progress * expansion
  }
}

/// A scrubbable row of thumbnails with the current item widened to its aspect ratio.
final class MediaGalleryThumbnailStrip: UIView, UICollectionViewDataSource, UICollectionViewDelegate {
  static let height: CGFloat = 42

  private let layout = MediaGalleryStripLayout()
  private lazy var collectionView = UICollectionView(frame: .zero, collectionViewLayout: layout)
  private var items: [MediaGalleryItem] = []
  private var currentIndex = 0
  /// While the user drags the strip, no item is widened so the row stays still under the finger.
  private var isScrubbing = false
  private var lastScrubbedIndex: Int?
  private var laidOutWidth: CGFloat = 0

  /// The user tapped or dragged to an item.
  var onSelect: ((Int) -> Void)?
  /// The user started or stopped dragging the strip; the gallery settles on a page once it stops.
  var onScrubChange: ((Bool) -> Void)?
  private let selectionFeedback = UISelectionFeedbackGenerator()

  init() {
    super.init(frame: .zero)
    translatesAutoresizingMaskIntoConstraints = false
    layout.widenedWidth = { [weak self] index in self?.widenedWidth(at: index) ?? MediaGalleryStripLayout.baseWidth }
    collectionView.backgroundColor = .clear
    collectionView.showsHorizontalScrollIndicator = false
    collectionView.contentInsetAdjustmentBehavior = .never
    collectionView.decelerationRate = .fast
    collectionView.dataSource = self
    collectionView.delegate = self
    collectionView.register(Cell.self, forCellWithReuseIdentifier: Cell.reuseIdentifier)
    collectionView.translatesAutoresizingMaskIntoConstraints = false
    addSubview(collectionView)
    NSLayoutConstraint.activate([
      collectionView.topAnchor.constraint(equalTo: topAnchor),
      collectionView.bottomAnchor.constraint(equalTo: bottomAnchor),
      collectionView.leadingAnchor.constraint(equalTo: leadingAnchor),
      collectionView.trailingAnchor.constraint(equalTo: trailingAnchor),
    ])
  }

  @available(*, unavailable)
  required init?(coder: NSCoder) {
    fatalError("init(coder:) has not been implemented")
  }

  override func layoutSubviews() {
    super.layoutSubviews()
    guard bounds.width != laidOutWidth else { return }
    laidOutWidth = bounds.width
    collectionView.layoutIfNeeded()
    follow(position: CGFloat(currentIndex), animated: false)
  }

  private func widenedWidth(at index: Int) -> CGFloat {
    guard items.indices.contains(index) else { return MediaGalleryStripLayout.baseWidth }
    let size = items[index].pixelSize ?? CGSize(width: 1, height: 1)
    return min(max(Self.height * size.width / max(size.height, 1), MediaGalleryStripLayout.baseWidth), Self.height * 1.8)
  }

  func update(items: [MediaGalleryItem], currentIndex: Int) {
    let previous = self.items
    self.items = items
    guard items.map(\.id) != previous.map(\.id) else {
      if !isScrubbing { self.currentIndex = currentIndex }
      // The same items with new details: a thumbnail that failed on an expired link tries again.
      if items != previous {
        for indexPath in collectionView.indexPathsForVisibleItems where items.indices.contains(indexPath.item) {
          (collectionView.cellForItem(at: indexPath) as? Cell)?.configure(items[indexPath.item])
        }
      }
      return
    }
    self.currentIndex = currentIndex
    isScrubbing = false
    layout.expansion = 1
    collectionView.reloadData()
    collectionView.layoutIfNeeded()
    follow(position: CGFloat(currentIndex), animated: false)
  }

  /// Centers a place in the gallery, which falls between two items while a page is being swiped.
  /// A drag of the strip itself leads instead.
  func follow(position: CGFloat, animated: Bool) {
    guard !isScrubbing, !items.isEmpty else { return }
    let clamped = min(max(0, position), CGFloat(items.count - 1))
    let offset = CGPoint(x: clamped * MediaGalleryStripLayout.step, y: 0)
    // Also stops a scroll under way, so it doesn't finish somewhere else.
    collectionView.setContentOffset(offset, animated: animated)
  }

  private var nearestIndex: Int? {
    guard !items.isEmpty else { return nil }
    return min(max(0, Int((collectionView.contentOffset.x / MediaGalleryStripLayout.step).rounded())), items.count - 1)
  }

  // MARK: Data source

  func collectionView(_ collectionView: UICollectionView, numberOfItemsInSection section: Int) -> Int {
    items.count
  }

  func collectionView(_ collectionView: UICollectionView, cellForItemAt indexPath: IndexPath) -> UICollectionViewCell {
    // swiftlint:disable:next force_cast
    let cell = collectionView.dequeueReusableCell(withReuseIdentifier: Cell.reuseIdentifier, for: indexPath) as! Cell
    cell.configure(items[indexPath.item])
    return cell
  }

  func collectionView(_ collectionView: UICollectionView, didSelectItemAt indexPath: IndexPath) {
    onSelect?(indexPath.item)
  }

  // MARK: Scrubbing

  func scrollViewWillBeginDragging(_ scrollView: UIScrollView) {
    // Caught again while still coasting: the same scrub goes on.
    guard !isScrubbing else { return }
    isScrubbing = true
    lastScrubbedIndex = currentIndex
    selectionFeedback.prepare()
    onScrubChange?(true)
    setExpansion(0)
  }

  func scrollViewDidScroll(_ scrollView: UIScrollView) {
    guard isScrubbing, let index = nearestIndex, index != lastScrubbedIndex else { return }
    lastScrubbedIndex = index
    selectionFeedback.selectionChanged()
    onSelect?(index)
  }

  func scrollViewWillEndDragging(
    _ scrollView: UIScrollView, withVelocity velocity: CGPoint, targetContentOffset: UnsafeMutablePointer<CGPoint>
  ) {
    // Comes to rest on a thumbnail, not between two.
    let step = MediaGalleryStripLayout.step
    targetContentOffset.pointee.x = (targetContentOffset.pointee.x / step).rounded() * step
  }

  func scrollViewDidEndDragging(_ scrollView: UIScrollView, willDecelerate decelerate: Bool) {
    if !decelerate { endScrubbing() }
  }

  func scrollViewDidEndDecelerating(_ scrollView: UIScrollView) {
    // Caught by a finger that is still down.
    guard !scrollView.isTracking else { return }
    endScrubbing()
  }

  private func endScrubbing() {
    guard isScrubbing else { return }
    isScrubbing = false
    if let index = lastScrubbedIndex {
      currentIndex = index
      onSelect?(index)
    }
    setExpansion(1)
    follow(position: CGFloat(currentIndex), animated: true)
    onScrubChange?(false)
  }

  private func setExpansion(_ expansion: CGFloat) {
    UIView.animate(
      withDuration: 0.3, delay: 0, usingSpringWithDamping: 0.9, initialSpringVelocity: 0,
      options: [.beginFromCurrentState, .allowUserInteraction]
    ) {
      self.layout.expansion = expansion
      self.layout.invalidateLayout()
      self.collectionView.layoutIfNeeded()
    }
  }

  /// Decoded straight at thumbnail size: an item without a small size falls back to the
  /// full photo, which a resize processor would decode in full first.
  static func request(url: URL) -> ImageRequest {
    ImageRequest(
      url: url,
      userInfo: [.thumbnailKey: ImageRequest.ThumbnailOptions(size: CGSize(width: 80, height: 80), unit: .points, contentMode: .aspectFill)]
    )
  }

  /// The strip's thumbnail for `item`, if it's in memory: small but whole, a better page
  /// placeholder than the blurred stripped thumbnail.
  static func cachedThumbnail(for item: MediaGalleryItem) -> UIImage? {
    guard let url = item.thumbnailURL ?? item.mediaURL else { return nil }
    return ImagePipeline.shared.cache.cachedImage(for: request(url: url), caches: .memory)?.image
  }

  // MARK: Cell

  private final class Cell: UICollectionViewCell {
    static let reuseIdentifier = "MediaGalleryThumbnailCell"
    private let imageView = UIImageView()
    private let videoBadge = UIImageView(image: UIImage(
      systemName: "play.fill",
      withConfiguration: UIImage.SymbolConfiguration(pointSize: 8, weight: .bold)
    ))
    private var task: ImageTask?
    private var itemID: Int64?
    private var thumbnailURL: URL?
    private var hasThumbnail = false

    override init(frame: CGRect) {
      super.init(frame: frame)
      imageView.contentMode = .scaleAspectFill
      imageView.clipsToBounds = true
      imageView.backgroundColor = .tertiarySystemFill
      imageView.layer.cornerRadius = 3
      contentView.addSubview(imageView)
      videoBadge.tintColor = .white
      videoBadge.layer.shadowColor = UIColor.black.cgColor
      videoBadge.layer.shadowOpacity = 0.5
      videoBadge.layer.shadowRadius = 1.5
      videoBadge.layer.shadowOffset = .zero
      videoBadge.isHidden = true
      contentView.addSubview(videoBadge)
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) {
      fatalError("init(coder:) has not been implemented")
    }

    override func layoutSubviews() {
      super.layoutSubviews()
      imageView.frame = bounds
      videoBadge.sizeToFit()
      videoBadge.frame.origin = CGPoint(x: imageView.frame.minX + 3, y: imageView.frame.maxY - videoBadge.bounds.height - 3)
    }

    override func prepareForReuse() {
      super.prepareForReuse()
      task?.cancel()
      task = nil
      itemID = nil
      thumbnailURL = nil
      hasThumbnail = false
      imageView.image = nil
    }

    func configure(_ item: MediaGalleryItem) {
      let url = item.thumbnailURL ?? item.mediaURL
      // A fresh link for the same item retries a thumbnail that failed on an expired one.
      guard itemID != item.id || (url != thumbnailURL && !hasThumbnail) else { return }
      task?.cancel()
      itemID = item.id
      thumbnailURL = url
      hasThumbnail = false
      videoBadge.isHidden = item.kind != .video
      imageView.image = item.strippedImage
      guard let url else { return }
      let request = MediaGalleryThumbnailStrip.request(url: url)
      if let cached = ImagePipeline.shared.cache.cachedImage(for: request, caches: .memory) {
        imageView.image = cached.image
        hasThumbnail = true
        return
      }
      let id = item.id
      task = ImagePipeline.shared.loadImage(with: request) { [weak self] result in
        guard let self, self.itemID == id, case let .success(response) = result else { return }
        self.imageView.image = response.image
        self.hasThumbnail = true
      }
    }
  }
}
