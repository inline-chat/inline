import CoreText
import InlineKit
import QuartzCore

#if os(macOS)
import AppKit

public typealias VoiceMessagePlatformView = NSView
public typealias VoiceMessagePlatformColor = NSColor
#else
import SwiftUI
import UIKit

public typealias VoiceMessagePlatformView = UIView
public typealias VoiceMessagePlatformColor = UIColor
#endif

/// A voice message in one Messages-style line: play glyph, centered waveform, time. Layers in a plain
/// AppKit or UIKit view, so it takes the frame its row gives it and nothing else moves it.
///
/// How it looks is all here: `Look`, `layoutContent` and `updateColors`, with the size its row gives it in
/// `rowHeight` and `preferredWidth`. Playback and downloads live in `VoiceMessageModel`.
@MainActor
public final class VoiceMessageView: VoiceMessagePlatformView {
  private enum Look {
    static let spacing: CGFloat = 10
    /// The button gets a little more room than the time.
    static let buttonSpacing: CGFloat = 12
    static let maximumWaveformWidth: CGFloat = 288
    #if os(macOS)
    static let glyphSize: CGFloat = 18
    static let ringDiameter: CGFloat = 22
    static let waveformHeight: CGFloat = 20
    static let fontSize: CGFloat = 11
    static let bars = VoiceWaveformLayer.Metrics(barWidth: 2, barSpacing: 2, minimumBarHeight: 2, alignment: .center)
    #else
    static let glyphSize: CGFloat = 20
    static let ringDiameter: CGFloat = 24
    static let waveformHeight: CGFloat = 22
    static let fontSize: CGFloat = 13
    static let bars = VoiceWaveformLayer.Metrics(barWidth: 2.5, barSpacing: 2, minimumBarHeight: 2.5, alignment: .center)
    /// The time grows with Dynamic Type up to here; larger leaves the waveform no room in a short memo's row.
    static let maximumFontSize: CGFloat = 17
    #endif
  }

  public nonisolated static let rowHeight: CGFloat = 28

  /// Grows with the memo's length like Messages does.
  public nonisolated static func preferredWidth(duration: Int32) -> CGFloat {
    min(132 + CGFloat(max(duration, 0)) * 6, 240)
  }

  private let model = VoiceMessageModel()

  private let glyph = VoiceMessageGlyphLayer()
  private let waveform = VoiceWaveformLayer(metrics: Look.bars)
  private let timeLayer = CATextLayer()

  private var outgoing = false
  private var accentColor: VoiceMessagePlatformColor?
  private var timeText = ""
  private var buttonFrame = CGRect.zero
  private var waveformFrame = CGRect.zero
  /// Where the finger or pointer holds the playback position; the player moves there on release.
  private var scrubProgress: CGFloat?
  private var isPressed = false { didSet { if isPressed != oldValue { updateButtonAppearance() } } }
  #if os(macOS)
  private var isScrubbing = false
  private var toolTipTag: NSView.ToolTipTag?
  #endif

  public init() {
    super.init(frame: .zero)
    #if os(macOS)
    wantsLayer = true
    layerContentsRedrawPolicy = .never
    let root = layer
    #else
    let root: CALayer? = layer
    backgroundColor = .clear
    #endif
    root?.addSublayer(glyph.layer)
    root?.addSublayer(waveform.layer)
    root?.addSublayer(timeLayer)
    timeLayer.truncationMode = .none
    timeLayer.alignmentMode = .right
    timeLayer.actions = ["contents": NSNull()]
    setUpInput()
    model.onChange = { [weak self] in self?.modelChanged(animated: true) }
  }

  @available(*, unavailable)
  required init?(coder: NSCoder) {
    fatalError("init(coder:) has not been implemented")
  }

  /// Incoming messages use the text color, or `accentColor` where a screen passes one.
  public func configure(message: Message, outgoing: Bool, accentColor: VoiceMessagePlatformColor? = nil) {
    let isSameMessage = model.message?.stableId == message.stableId
    if !isSameMessage { resetInteraction() }
    if outgoing != self.outgoing || accentColor != self.accentColor {
      self.outgoing = outgoing
      self.accentColor = accentColor
      updateColors()
    }
    let onChange = model.onChange
    model.onChange = nil
    model.configure(message: message)
    model.onChange = onChange
    waveform.setLevels(model.levels)
    modelChanged(animated: isSameMessage)
  }

  // MARK: - State

  private func modelChanged(animated: Bool) {
    let state = model.state
    let symbol: VoiceMessageGlyphLayer.Symbol = switch state.action {
    case .play: .play
    case .pause: .pause
    case .download: .download
    case .cancelDownload: .cancel
    case .retryDownload: .retry
    }
    glyph.setSymbol(symbol, animated: animated && isOnScreen && !Self.reducesMotion)
    glyph.setDownloadProgress(state.action == .cancelDownload ? CGFloat(state.downloadProgress ?? 0) : nil)
    updatePosition()
    updateAccessibility()
  }

  private func updatePosition() {
    let state = model.state
    if let scrubProgress {
      waveform.setProgress(scrubProgress)
    } else {
      waveform.setProgress(CGFloat(state.progress), remaining: isOnScreen ? state.remaining : nil)
    }
    setTime(Self.timeText(for: state, scrubProgress: scrubProgress))
  }

  private func setTime(_ text: String) {
    guard text != timeText else { return }
    let needsWidth = timeWidth(text) != timeWidth(timeText)
    timeText = text
    withoutLayerActions { timeLayer.string = text }
    if needsWidth { setNeedsContentLayout() }
  }

  static func timeText(for state: VoiceMessageModel.State, scrubProgress: CGFloat?) -> String {
    if let scrubProgress { return format(state.duration * Double(scrubProgress)) }
    if state.action == .retryDownload { return String(localized: "Failed") }
    // Never 100%: wider than the time, it would take bars away just before the time replaces it.
    if let progress = state.downloadProgress { return "\(min(Int((progress * 100).rounded()), 99))%" }
    return format(state.isCurrent ? state.currentTime : state.duration)
  }

  static func format(_ duration: TimeInterval) -> String {
    let seconds = max(Int(duration.rounded()), 0)
    return String(format: "%d:%02d", seconds / 60, seconds % 60)
  }

  private var isOnScreen: Bool { window != nil }

  private func windowChanged() {
    if window == nil {
      // A press or drag cut off by a reload or scroll never gets its end.
      resetInteraction()
      model.stop()
      waveform.stopAnimating()
    } else {
      model.start()
      updateColors()
      setNeedsContentLayout()
      modelChanged(animated: false)
    }
  }

  // MARK: - Layout

  private func layoutContent() {
    let scale = displayScale
    guard bounds.width > 0, scale > 0 else { return }
    let font = timeFont
    let lineHeight = ceil(CTFontGetAscent(font) + CTFontGetDescent(font))
    func centered(_ height: CGFloat) -> CGFloat { ((bounds.height - height) / 2 * scale).rounded() / scale }
    buttonFrame = CGRect(x: 0, y: centered(Look.ringDiameter), width: Look.ringDiameter, height: Look.ringDiameter)
    // As wide as the longest time it will count to, so playing never moves the waveform.
    let longest = max(timeWidth(timeText), timeWidth(Self.format(model.state.duration)))
    let x = buttonFrame.maxX + Look.buttonSpacing
    waveformFrame = CGRect(
      x: x, y: centered(Look.waveformHeight),
      width: max(0, min(bounds.width - x - Look.spacing - longest, Look.maximumWaveformWidth)),
      height: Look.waveformHeight
    )
    let timeFrame = CGRect(x: bounds.width - longest, y: centered(lineHeight), width: longest, height: lineHeight)

    withoutLayerActions {
      timeLayer.contentsScale = scale
      timeLayer.font = font
      timeLayer.fontSize = CTFontGetSize(font)
      timeLayer.frame = timeFrame
    }
    glyph.layout(
      center: CGPoint(x: buttonFrame.midX, y: buttonFrame.midY),
      glyphSize: Look.glyphSize,
      ringDiameter: Look.ringDiameter,
      scale: scale
    )
    waveform.layout(in: waveformFrame, scale: scale)
    updateToolTip()
  }

  private func timeWidth(_ text: String) -> CGFloat {
    let attributes = [kCTFontAttributeName: timeFont] as CFDictionary
    guard let string = CFAttributedStringCreate(nil, text as CFString, attributes) else { return 0 }
    return ceil(CTLineGetTypographicBounds(CTLineCreateWithAttributedString(string), nil, nil, nil))
  }

  /// Easier to hit than it looks: the button's column, up to the waveform.
  private func isOnButton(_ point: CGPoint) -> Bool {
    point.x < waveformFrame.minX - Look.buttonSpacing / 2
  }

  private func updateButtonAppearance() {
    glyph.layer.opacity = isPressed ? 0.5 : 1
  }

  private func progress(at point: CGPoint) -> CGFloat {
    guard waveform.contentWidth > 0 else { return 0 }
    return min(max((point.x - waveformFrame.minX) / waveform.contentWidth, 0), 1)
  }

  private func resetInteraction() {
    scrubProgress = nil
    isPressed = false
    #if os(macOS)
    isScrubbing = false
    #endif
  }

  private func scrub(to point: CGPoint) {
    scrubProgress = progress(at: point)
    updatePosition()
  }

  private func endScrubbing(apply: Bool) {
    guard let progress = scrubProgress else { return }
    scrubProgress = nil
    if apply { model.seek(to: Double(progress)) }
    updatePosition()
    updateAccessibility()
  }

  // MARK: - Colors

  private func updateColors() {
    resolvingColors {
      let tint: VoiceMessagePlatformColor
      let track: VoiceMessagePlatformColor
      let time: VoiceMessagePlatformColor
      if outgoing {
        tint = .white
        track = .white.withAlphaComponent(0.42)
        time = .white.withAlphaComponent(0.9)
      } else {
        tint = accentColor ?? Self.label
        track = Self.secondaryLabel.withMultipliedAlpha(0.45)
        time = Self.secondaryLabel
      }
      withoutLayerActions { timeLayer.foregroundColor = time.cgColor }
      glyph.setColors(symbol: tint.cgColor, track: track.cgColor)
      waveform.setColors(played: tint.cgColor, unplayed: track.cgColor)
    }
  }

  private static func accessibilityLabel(for action: VoiceMessageModel.Action) -> String {
    switch action {
    case .play: String(localized: "Play voice message")
    case .pause: String(localized: "Pause voice message")
    case .download: String(localized: "Download voice message")
    case .cancelDownload: String(localized: "Cancel download")
    case .retryDownload: String(localized: "Retry voice message download")
    }
  }

  private var accessibilityTime: String {
    let state = model.state
    let length = Self.format(state.duration)
    return state.isCurrent ? String(localized: "\(Self.format(state.currentTime)) of \(length)") : length
  }
}

// MARK: - AppKit

#if os(macOS)
extension VoiceMessageView: NSViewToolTipOwner {
  private static let label = NSColor.labelColor
  private static let secondaryLabel = NSColor.secondaryLabelColor
  private static var reducesMotion: Bool { NSWorkspace.shared.accessibilityDisplayShouldReduceMotion }

  override public var isFlipped: Bool { true }
  override public var intrinsicContentSize: NSSize { NSSize(width: NSView.noIntrinsicMetric, height: Self.rowHeight) }
  /// Like the rest of the row, plays from the first click in a window that isn't active.
  override public func acceptsFirstMouse(for _: NSEvent?) -> Bool { true }

  private var displayScale: CGFloat { window?.backingScaleFactor ?? NSScreen.main?.backingScaleFactor ?? 2 }
  private var timeFont: CTFont { NSFont.monospacedDigitSystemFont(ofSize: Look.fontSize, weight: .regular) }

  private func setNeedsContentLayout() { needsLayout = true }

  private func resolvingColors(_ body: () -> Void) {
    effectiveAppearance.performAsCurrentDrawingAppearance(body)
  }

  override public func layout() {
    super.layout()
    layoutContent()
  }

  override public func viewDidMoveToWindow() {
    super.viewDidMoveToWindow()
    windowChanged()
  }

  override public func viewDidChangeBackingProperties() {
    super.viewDidChangeBackingProperties()
    needsLayout = true
  }

  override public func viewDidChangeEffectiveAppearance() {
    super.viewDidChangeEffectiveAppearance()
    updateColors()
  }

  private func setUpInput() {
    setAccessibilityElement(true)
    setAccessibilityRole(.button)
  }

  private func location(of event: NSEvent) -> CGPoint { convert(event.locationInWindow, from: nil) }

  override public func mouseDown(with event: NSEvent) {
    let point = location(of: event)
    if isOnButton(point) {
      isPressed = true
    } else if model.canSeek, waveformFrame.insetBy(dx: -Look.spacing / 2, dy: -4).contains(point) {
      isScrubbing = true
      scrub(to: point)
    } else {
      super.mouseDown(with: event)
    }
  }

  override public func mouseDragged(with event: NSEvent) {
    let point = location(of: event)
    if isScrubbing {
      scrub(to: point)
    } else if isPressed {
      isPressed = isOnButton(point) && bounds.contains(point)
    } else {
      super.mouseDragged(with: event)
    }
  }

  override public func mouseUp(with event: NSEvent) {
    if isScrubbing {
      isScrubbing = false
      endScrubbing(apply: true)
    } else if isPressed {
      isPressed = false
      model.performAction()
    } else {
      super.mouseUp(with: event)
    }
  }

  private func updateToolTip() {
    if let toolTipTag { removeToolTip(toolTipTag) }
    toolTipTag = addToolTip(buttonFrame, owner: self, userData: nil)
  }

  public func view(
    _: NSView, stringForToolTip _: NSView.ToolTipTag, point _: NSPoint, userData _: UnsafeMutableRawPointer?
  ) -> String {
    Self.accessibilityLabel(for: model.state.action)
  }

  private func updateAccessibility() {
    setAccessibilityLabel(Self.accessibilityLabel(for: model.state.action))
    setAccessibilityValue(accessibilityTime)
  }

  override public func accessibilityPerformPress() -> Bool {
    model.performAction()
    return true
  }
}

private extension NSColor {
  func withMultipliedAlpha(_ factor: CGFloat) -> NSColor {
    let resolved = usingColorSpace(.sRGB) ?? self
    return resolved.withAlphaComponent(resolved.alphaComponent * factor)
  }
}

// MARK: - UIKit

#else
extension VoiceMessageView: UIGestureRecognizerDelegate {
  private static let label = UIColor.label
  private static let secondaryLabel = UIColor.secondaryLabel
  private static var reducesMotion: Bool { UIAccessibility.isReduceMotionEnabled }

  override public var intrinsicContentSize: CGSize {
    CGSize(width: UIView.noIntrinsicMetric, height: Self.rowHeight)
  }

  private var displayScale: CGFloat { traitCollection.displayScale }
  private var timeFont: CTFont {
    let size = min(
      UIFontMetrics(forTextStyle: .footnote).scaledValue(for: Look.fontSize, compatibleWith: traitCollection),
      Look.maximumFontSize
    )
    return UIFont.monospacedDigitSystemFont(ofSize: size, weight: .regular)
  }

  private func setNeedsContentLayout() { setNeedsLayout() }

  private func resolvingColors(_ body: () -> Void) {
    traitCollection.performAsCurrent(body)
  }

  override public func layoutSubviews() {
    super.layoutSubviews()
    layoutContent()
  }

  override public func didMoveToWindow() {
    super.didMoveToWindow()
    windowChanged()
  }

  private func setUpInput() {
    isAccessibilityElement = true
    let pan = UIPanGestureRecognizer(target: self, action: #selector(handlePan(_:)))
    pan.delegate = self
    addGestureRecognizer(pan)
    // Not a `UIControl`: a collection view won't open a message's menu from a hold on one.
    addGestureRecognizer(UITapGestureRecognizer(target: self, action: #selector(handleTap(_:))))
    registerForTraitChanges([UITraitUserInterfaceStyle.self, UITraitAccessibilityContrast.self]) { (view: Self, _) in
      view.updateColors()
    }
    registerForTraitChanges([UITraitPreferredContentSizeCategory.self, UITraitDisplayScale.self]) { (view: Self, _) in
      view.setNeedsLayout()
    }
  }

  override public func touchesBegan(_ touches: Set<UITouch>, with event: UIEvent?) {
    super.touchesBegan(touches, with: event)
    isPressed = true
  }

  override public func touchesEnded(_ touches: Set<UITouch>, with event: UIEvent?) {
    super.touchesEnded(touches, with: event)
    isPressed = false
  }

  override public func touchesCancelled(_ touches: Set<UITouch>, with event: UIEvent?) {
    super.touchesCancelled(touches, with: event)
    isPressed = false
  }

  @objc private func handleTap(_ tap: UITapGestureRecognizer) {
    // The whole message plays and pauses; only the button, an xmark by then, cancels a download.
    guard model.state.action != .cancelDownload || isOnButton(tap.location(in: self)) else { return }
    model.performAction()
  }

  /// Whether a sideways drag from here moves playback. Only the loaded message scrubs, so a swipe on any
  /// other one still replies.
  public func scrubs(at point: CGPoint) -> Bool {
    model.state.isCurrent && waveformFrame.insetBy(dx: -Look.spacing / 2, dy: -8).contains(point)
  }

  override public func gestureRecognizerShouldBegin(_ gesture: UIGestureRecognizer) -> Bool {
    guard let pan = gesture as? UIPanGestureRecognizer, pan.view === self else {
      return super.gestureRecognizerShouldBegin(gesture)
    }
    let velocity = pan.velocity(in: self)
    return abs(velocity.x) > abs(velocity.y) && scrubs(at: pan.location(in: self))
  }

  @objc private func handlePan(_ pan: UIPanGestureRecognizer) {
    switch pan.state {
    case .began, .changed: scrub(to: pan.location(in: self))
    case .ended: endScrubbing(apply: true)
    default: endScrubbing(apply: false)
    }
  }

  private func updateToolTip() {}

  private func updateAccessibility() {
    accessibilityLabel = Self.accessibilityLabel(for: model.state.action)
    accessibilityValue = accessibilityTime
    accessibilityTraits = model.state.isCurrent ? [.button, .adjustable] : .button
  }

  override public func accessibilityActivate() -> Bool {
    model.performAction()
    return true
  }

  override public func accessibilityIncrement() { skip(by: 5) }
  override public func accessibilityDecrement() { skip(by: -5) }

  private func skip(by seconds: TimeInterval) {
    let state = model.state
    guard state.isCurrent, state.duration > 0 else { return }
    model.seek(to: min(max((state.currentTime + seconds) / state.duration, 0), 1))
  }
}

private extension UIColor {
  func withMultipliedAlpha(_ factor: CGFloat) -> UIColor {
    UIColor { traits in
      let resolved = self.resolvedColor(with: traits)
      return resolved.withAlphaComponent(resolved.cgColor.alpha * factor)
    }
  }
}

/// `VoiceMessageView` for SwiftUI screens outside the message list.
public struct VoiceMessageBubble: UIViewRepresentable {
  private let message: Message
  private let outgoing: Bool
  private let accentColor: UIColor

  public init(message: Message, outgoing: Bool, accentColor: UIColor) {
    self.message = message
    self.outgoing = outgoing
    self.accentColor = accentColor
  }

  public func makeUIView(context _: Context) -> VoiceMessageView {
    VoiceMessageView()
  }

  public func updateUIView(_ view: VoiceMessageView, context _: Context) {
    view.configure(message: message, outgoing: outgoing, accentColor: accentColor)
  }

  public func sizeThatFits(_ proposal: ProposedViewSize, uiView: VoiceMessageView, context _: Context) -> CGSize? {
    CGSize(width: proposal.replacingUnspecifiedDimensions().width, height: uiView.intrinsicContentSize.height)
  }
}
#endif
