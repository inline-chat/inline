import Accessibility
import Foundation
import QuartzCore

#if os(macOS)
import AppKit
#else
import UIKit
#endif

/// Ticks with the screen, at most 60 times a second.
@MainActor
final class StickerClock: NSObject {
  private let onTick: (TimeInterval) -> Void
  private var link: CADisplayLink?
  private var last: CFTimeInterval?

  init(onTick: @escaping (TimeInterval) -> Void) { self.onTick = onTick }

  func start() {
    guard link == nil else { return }
    #if os(macOS)
    // A link belongs to a screen and falls silent when it is unplugged.
    guard let link = (NSScreen.main ?? NSScreen.screens.first)?.displayLink(target: self, selector: #selector(tick)) else { return }
    NotificationCenter.default.addObserver(
      self, selector: #selector(screensChanged), name: NSApplication.didChangeScreenParametersNotification, object: nil
    )
    #else
    let link = CADisplayLink(target: self, selector: #selector(tick))
    #endif
    link.preferredFrameRateRange = CAFrameRateRange(minimum: 30, maximum: 60, preferred: 60)
    link.add(to: .main, forMode: .common)
    self.link = link
  }

  func stop() {
    guard let link else { return }
    link.invalidate()
    self.link = nil
    last = nil
    NotificationCenter.default.removeObserver(self)
  }

  @objc private func screensChanged() {
    stop()
    start()
  }

  @objc private func tick(_ link: CADisplayLink) {
    let now = link.targetTimestamp
    // After a stall the stickers go on from where they were.
    let interval = last.map { min(now - $0, 0.1) } ?? 0
    last = now
    onTick(interval)
  }
}

/// The settings that ask for stickers to hold still.
@MainActor
final class StickerPlaybackConditions: NSObject {
  var onChange: (() -> Void)?
  private(set) var allowsMotion = true

  override init() {
    super.init()
    let center = NotificationCenter.default
    #if os(macOS)
    NSWorkspace.shared.notificationCenter.addObserver(
      self, selector: #selector(changed), name: NSWorkspace.accessibilityDisplayOptionsDidChangeNotification, object: nil
    )
    #else
    center.addObserver(self, selector: #selector(changed), name: UIAccessibility.reduceMotionStatusDidChangeNotification, object: nil)
    #endif
    center.addObserver(self, selector: #selector(changedOffMain), name: .NSProcessInfoPowerStateDidChange, object: nil)
    center.addObserver(
      self, selector: #selector(changed), name: AccessibilitySettings.animatedImagesEnabledDidChangeNotification, object: nil
    )
    update()
  }

  @objc private nonisolated func changedOffMain() { Task { @MainActor in changed() } }

  @objc private func changed() {
    update()
    onChange?()
  }

  private func update() {
    #if os(macOS)
    let reducesMotion = NSWorkspace.shared.accessibilityDisplayShouldReduceMotion
    #else
    let reducesMotion = UIAccessibility.isReduceMotionEnabled
    #endif
    allowsMotion = !reducesMotion && !ProcessInfo.processInfo.isLowPowerModeEnabled && AccessibilitySettings.animatedImagesEnabled
  }
}
