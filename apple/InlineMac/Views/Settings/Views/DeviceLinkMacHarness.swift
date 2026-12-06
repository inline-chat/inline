#if DEBUG
import AppKit
import InlineKit
import InlineUI
import SwiftUI

/// Debug builds only: the scan-to-sign-in screens for
/// `--peerinfo-harness --peerinfo-harness-case device-link-…` (see
/// `DeviceLinkDebugFixture.Case`), with a fixed code and request. Nothing reaches the server.
struct DeviceLinkMacHarnessCase: View {
  let harnessCase: DeviceLinkDebugFixture.Case

  init(harnessCase: DeviceLinkDebugFixture.Case) {
    self.harnessCase = harnessCase
    // Before the panel's task starts, so it shows the fixture code.
    DeviceLinkSignIn.harnessCode = DeviceLinkDebugFixture.code
  }

  var body: some View {
    switch harnessCase {
      case .getStarted:
        Onboarding(initialRoute: .getStarted)
          .frame(width: Self.size(for: harnessCase).width, height: Self.size(for: harnessCase).height)
      case .settings:
        AccountSessionsSettingsDetailView()
          .frame(width: Self.size(for: harnessCase).width, height: Self.size(for: harnessCase).height)
      case .scanner:
        LinkDeviceSheet(onChange: {})
      case .approval:
        LinkDeviceSheet(approval: DeviceLinkDebugFixture.approval(pasted: true), onChange: {})
    }
  }

  static func size(for harnessCase: DeviceLinkDebugFixture.Case) -> NSSize {
    switch harnessCase {
      case .getStarted: NSSize(width: 900, height: 620)
      case .settings: NSSize(width: 640, height: 420)
      case .scanner: NSSize(width: 400, height: 460)
      case .approval: NSSize(width: 400, height: 460)
    }
  }
}

/// `--peerinfo-harness-snapshot PATH`: draws a device-link case into a PNG at
/// 2x without ever putting a window on screen, then quits. For unattended
/// captures that must not take focus or need screen recording.
@MainActor
enum DeviceLinkMacSnapshot {
  private static var window: NSWindow?

  static var path: String? {
    let arguments = CommandLine.arguments
    guard let index = arguments.firstIndex(of: "--peerinfo-harness-snapshot"), index + 1 < arguments.count else {
      return nil
    }
    return arguments[index + 1]
  }

  static func run(to path: String, dependencies: AppDependencies) {
    NSApp.setActivationPolicy(.prohibited)
    guard let harnessCase = DeviceLinkDebugFixture.requested else {
      fail("No --peerinfo-harness-case device-link-… given")
      return
    }
    let size = DeviceLinkMacHarnessCase.size(for: harnessCase)
    let controller = NSHostingController(
      rootView: DeviceLinkMacHarnessCase(harnessCase: harnessCase)
        .environment(dependencies: dependencies)
        // A borderless window draws no background of its own; a sheet would.
        .background(Color(nsColor: .windowBackgroundColor))
    )
    controller.sizingOptions = []
    let window = NSWindow(
      contentRect: NSRect(origin: NSPoint(x: -20_000, y: -20_000), size: size),
      styleMask: [.borderless],
      backing: .buffered,
      defer: false
    )
    window.contentViewController = controller
    window.setContentSize(size)
    window.setFrameOrigin(NSPoint(x: -20_000, y: -20_000))
    // Ordered in far off screen so SwiftUI runs its tasks; never key, never active.
    window.orderFrontRegardless()
    self.window = window

    Task { @MainActor in
      try? await Task.sleep(for: .seconds(3))
      guard let view = window.contentView else {
        fail("No content view")
        return
      }
      view.layoutSubtreeIfNeeded()
      let bounds = view.bounds
      guard let rep = NSBitmapImageRep(
        bitmapDataPlanes: nil,
        pixelsWide: Int(bounds.width * 2),
        pixelsHigh: Int(bounds.height * 2),
        bitsPerSample: 8,
        samplesPerPixel: 4,
        hasAlpha: true,
        isPlanar: false,
        colorSpaceName: .deviceRGB,
        bytesPerRow: 0,
        bitsPerPixel: 0
      ) else {
        fail("Could not make a bitmap")
        return
      }
      rep.size = bounds.size
      view.cacheDisplay(in: bounds, to: rep)
      do {
        try rep.representation(using: .png, properties: [:])?.write(to: URL(fileURLWithPath: path))
        exit(0)
      } catch {
        fail("Could not write \(path): \(error)")
      }
    }
  }

  private static func fail(_ message: String) {
    FileHandle.standardError.write(Data("device-link snapshot: \(message)\n".utf8))
    exit(1)
  }
}
#endif
