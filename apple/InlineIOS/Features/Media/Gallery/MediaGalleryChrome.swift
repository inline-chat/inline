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

/// Caption, thumbnail strip, video controls, and share with the position counter.
/// Everything else lives in the top menu.
final class MediaGalleryBottomBar: MediaGalleryPassthroughView {
  let strip = MediaGalleryThumbnailStrip()
  let videoControls = MediaGalleryVideoControls()
  let shareButton = MediaGalleryChromeStyle.iconButton("square.and.arrow.up", label: String(localized: "Share"))

  private let captionPanel = MediaGalleryChromeStyle.glassPanel(cornerRadius: 18)
  private let captionScroll = UIScrollView()
  private let captionLabel = UILabel()
  private let counterPanel = MediaGalleryChromeStyle.glassPanel(cornerRadius: 16)
  private let counterLabel = UILabel()
  private var captionHeight: NSLayoutConstraint!
  private var isCaptionExpanded = false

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
    let captionRow = UIView()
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

    // As in Photos, a video's controls sit above the thumbnail strip.
    let stack = UIStackView(arrangedSubviews: [captionRow, videoControls, strip, actions])
    stack.axis = .vertical
    stack.spacing = 10
    stack.translatesAutoresizingMaskIntoConstraints = false
    addSubview(stack)

    captionHeight = captionScroll.heightAnchor.constraint(equalToConstant: 0)
    NSLayoutConstraint.activate([
      stack.topAnchor.constraint(equalTo: topAnchor, constant: 8),
      stack.leadingAnchor.constraint(equalTo: safeAreaLayoutGuide.leadingAnchor),
      stack.trailingAnchor.constraint(equalTo: safeAreaLayoutGuide.trailingAnchor),
      stack.bottomAnchor.constraint(equalTo: safeAreaLayoutGuide.bottomAnchor, constant: -4),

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
      videoControls.heightAnchor.constraint(equalToConstant: 48),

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
    captionLabel.text = caption
    isCaptionExpanded = false
    captionLabel.numberOfLines = 3
    counterLabel.text = counter
    counterPanel.isHidden = counter == nil
    let captionHidden = caption?.isEmpty ?? true
    let rowsChange = captionPanel.superview?.isHidden != captionHidden || videoControls.isHidden == isVideo
    let apply = {
      // Stack views count repeated hides inside animations; set only what changes.
      if let row = self.captionPanel.superview, row.isHidden != captionHidden { row.isHidden = captionHidden }
      if self.videoControls.isHidden == isVideo { self.videoControls.isHidden = !isVideo }
      self.setNeedsLayout()
    }
    // Paging between a photo with a caption and one without, or to a video, grows or shrinks
    // the bar; animate it rather than jumping the strip.
    if animated, rowsChange, window != nil {
      UIView.animate(withDuration: 0.22, delay: 0, options: [.beginFromCurrentState, .allowUserInteraction]) {
        apply()
        self.superview?.layoutIfNeeded()
      }
    } else {
      apply()
    }
  }

  /// The strip shows once the gallery has more than one item, which for a chat is usually just
  /// after the open lands; it grows in rather than popping the bar taller.
  func setStripVisible(_ visible: Bool, animated: Bool) {
    guard strip.isHidden == visible else { return }
    strip.isHidden = !visible
    guard animated, visible, window != nil else { return }
    // An explicit fade: the strip appears in the same pass that reloads it and resizes the bar.
    let fade = CABasicAnimation(keyPath: "opacity")
    fade.fromValue = 0
    fade.toValue = 1
    fade.duration = 0.25
    fade.timingFunction = CAMediaTimingFunction(name: .easeOut)
    strip.layer.add(fade, forKey: "appear")
    UIView.animate(withDuration: 0.25, delay: 0, options: [.beginFromCurrentState, .allowUserInteraction]) {
      self.superview?.layoutIfNeeded()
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
  /// From iOS 26 the slider's thumb trails the finger and keeps moving after it lifts. The scrub
  /// lasts until the thumb has stopped, so the video lands where the finger let go.
  private var settleLink: CADisplayLink?
  private var framesSinceThumbMoved = 0
  private var isSettling: Bool { settleLink != nil }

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
    // While scrubbing, the label follows the thumb rather than the seek catching up.
    if isScrubbing {
      elapsedLabel.text = Self.format(Double(slider.value) * duration)
    } else {
      elapsedLabel.text = Self.format(elapsed)
      slider.value = duration > 0 ? Float(elapsed / duration) : 0
    }
    playButton.setImage(
      UIImage(
        systemName: isPlaying ? "pause.fill" : "play.fill",
        withConfiguration: UIImage.SymbolConfiguration(pointSize: 17, weight: .medium)
      ),
      for: .normal
    )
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
    // The display link keeps this view alive; a scrub still settling ends where the thumb is.
    if window == nil, isSettling { finishScrub() }
  }
}

// MARK: - Thumbnail strip

/// A scrubbable row of thumbnails with the current item widened to its aspect ratio.
final class MediaGalleryThumbnailStrip: UIView, UICollectionViewDataSource, UICollectionViewDelegateFlowLayout {
  static let height: CGFloat = 42
  private static let baseWidth: CGFloat = 28
  private static let spacing: CGFloat = 2
  private static let currentMargin: CGFloat = 6

  private let layout = UICollectionViewFlowLayout()
  private lazy var collectionView = UICollectionView(frame: .zero, collectionViewLayout: layout)
  private var items: [MediaGalleryItem] = []
  private var currentIndex = 0
  /// While the user drags the strip, no item is widened so the row stays still under the finger.
  private var isScrubbing = false
  private var lastScrubbedIndex: Int?

  /// The user tapped or dragged to an item.
  var onSelect: ((Int) -> Void)?
  /// The user started or stopped dragging the strip; the gallery settles on a page once it stops.
  var onScrubChange: ((Bool) -> Void)?
  private let selectionFeedback = UISelectionFeedbackGenerator()

  init() {
    super.init(frame: .zero)
    translatesAutoresizingMaskIntoConstraints = false
    layout.scrollDirection = .horizontal
    layout.minimumLineSpacing = Self.spacing
    layout.minimumInteritemSpacing = Self.spacing
    collectionView.backgroundColor = .clear
    collectionView.showsHorizontalScrollIndicator = false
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
    let inset = max(0, bounds.width / 2 - Self.baseWidth / 2)
    if layout.sectionInset.left != inset {
      layout.sectionInset = UIEdgeInsets(top: 0, left: inset, bottom: 0, right: inset)
      layout.invalidateLayout()
      collectionView.layoutIfNeeded()
      scrollToCurrent(animated: false)
    }
  }

  func update(items: [MediaGalleryItem], currentIndex: Int, animated: Bool) {
    let itemsChanged = items.map(\.id) != self.items.map(\.id)
    self.items = items
    guard !isScrubbing || itemsChanged else { return }
    let indexChanged = currentIndex != self.currentIndex
    self.currentIndex = currentIndex
    if itemsChanged {
      isScrubbing = false
      collectionView.reloadData()
      collectionView.layoutIfNeeded()
      scrollToCurrent(animated: false)
    } else if indexChanged {
      let changes = {
        self.layout.invalidateLayout()
        self.collectionView.layoutIfNeeded()
        self.scrollToCurrent(animated: false)
      }
      animated ? UIView.animate(withDuration: 0.25, animations: changes) : changes()
    }
  }

  private func scrollToCurrent(animated: Bool) {
    guard items.indices.contains(currentIndex),
          let attributes = layout.layoutAttributesForItem(at: IndexPath(item: currentIndex, section: 0))
    else { return }
    let x = attributes.center.x - collectionView.bounds.width / 2
    let maxX = max(0, collectionView.contentSize.width - collectionView.bounds.width)
    collectionView.setContentOffset(CGPoint(x: min(max(0, x), maxX), y: 0), animated: animated)
  }

  private func indexNearestCenter() -> Int? {
    let center = CGPoint(x: collectionView.contentOffset.x + collectionView.bounds.width / 2, y: Self.height / 2)
    if let indexPath = collectionView.indexPathForItem(at: center) {
      return indexPath.item
    }
    return collectionView.indexPathsForVisibleItems.min {
      guard let a = collectionView.layoutAttributesForItem(at: $0),
            let b = collectionView.layoutAttributesForItem(at: $1) else { return false }
      return abs(a.center.x - center.x) < abs(b.center.x - center.x)
    }?.item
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

  func collectionView(
    _ collectionView: UICollectionView,
    layout collectionViewLayout: UICollectionViewLayout,
    sizeForItemAt indexPath: IndexPath
  ) -> CGSize {
    guard !isScrubbing, indexPath.item == currentIndex else {
      return CGSize(width: Self.baseWidth, height: Self.height)
    }
    let size = items[indexPath.item].pixelSize ?? CGSize(width: 1, height: 1)
    let width = min(max(Self.height * size.width / max(size.height, 1), Self.baseWidth), Self.height * 1.8)
    return CGSize(width: width + Self.currentMargin * 2, height: Self.height)
  }

  func collectionView(_ collectionView: UICollectionView, didSelectItemAt indexPath: IndexPath) {
    onSelect?(indexPath.item)
  }

  // MARK: Scrubbing

  func scrollViewWillBeginDragging(_ scrollView: UIScrollView) {
    isScrubbing = true
    lastScrubbedIndex = currentIndex
    selectionFeedback.prepare()
    onScrubChange?(true)
    UIView.animate(withDuration: 0.2) {
      self.layout.invalidateLayout()
      self.collectionView.layoutIfNeeded()
    }
  }

  func scrollViewDidScroll(_ scrollView: UIScrollView) {
    guard isScrubbing, let index = indexNearestCenter(), index != lastScrubbedIndex else { return }
    lastScrubbedIndex = index
    selectionFeedback.selectionChanged()
    onSelect?(index)
  }

  func scrollViewDidEndDragging(_ scrollView: UIScrollView, willDecelerate decelerate: Bool) {
    if !decelerate { endScrubbing() }
  }

  func scrollViewDidEndDecelerating(_ scrollView: UIScrollView) {
    endScrubbing()
  }

  private func endScrubbing() {
    guard isScrubbing else { return }
    isScrubbing = false
    if let index = lastScrubbedIndex { currentIndex = index }
    onScrubChange?(false)
    UIView.animate(withDuration: 0.25) {
      self.layout.invalidateLayout()
      self.collectionView.layoutIfNeeded()
      self.scrollToCurrent(animated: false)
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
      // The current item's margin is part of its cell, so the image stays inset.
      let inset = bounds.width > MediaGalleryThumbnailStrip.baseWidth + 1 ? MediaGalleryThumbnailStrip.currentMargin : 0
      imageView.frame = bounds.insetBy(dx: inset, dy: 0)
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
