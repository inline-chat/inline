

#if canImport(UIKit)
import UIKit
#elseif canImport(AppKit)
import AppKit
#endif

@MainActor
enum ScreenMetrics {
  static var height: CGFloat? {
    #if os(iOS) || os(tvOS)
    // Sizes how many messages a chat loads first, not a layout: the screen's height is the
    // tallest any of the app's windows can grow, so a resized window never loads too few.
    return UIScreen.main.bounds.height
    #elseif os(macOS)
    // Get main window height for macOS
    if let window = NSApplication.shared.mainWindow {
      return window.frame.height
    }
    // Fallback to screen height if no window is available
    return NSScreen.main?.frame.height
    #endif
  }
}
