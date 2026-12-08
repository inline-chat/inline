import SwiftUI
import UIKit

/// One gate for every source of split-view navigation. iPad windows stay in this lane at every
/// width, because the split view adapts to compact widths itself. Other devices use it while
/// their scene is regular in both dimensions, as an unfolded iPhone Duo is, and return to the
/// phone tabs when it folds. A phone in landscape is vertically compact and keeps the tabs.
/// Pre-iPadOS 26 retains the phone UI.
@MainActor
enum IPadNavigationLane {
  static let canonicalTab = AppTab.allChats
  static let routeBuckets = AppTab.allCases

  /// Whether this device can show the split view at all, for app-wide surfaces with no scene,
  /// such as the hardware keyboard command menu.
  static var isPadDevice: Bool {
    guard UIDevice.current.userInterfaceIdiom == .pad else { return false }
    if #available(iOS 26.0, *) {
      return true
    }
    return false
  }

  /// Whether a scene with these size classes shows the split view. Read the size classes in the
  /// view that lays out the scene; the scene root mirrors the answer into its router
  /// (`Router.usesSplitView`) for navigation code that has no environment.
  static func usesSplitView(
    horizontalSizeClass: UserInterfaceSizeClass?,
    verticalSizeClass: UserInterfaceSizeClass?
  ) -> Bool {
    guard #available(iOS 26.0, *) else { return false }
    if isPadDevice { return true }
    return horizontalSizeClass == .regular && verticalSizeClass == .regular
  }

  /// Moves a router into or out of the split view as its scene changes size. Entering it gathers
  /// the visible route into the canonical tab, as a restored phone state is.
  static func apply(_ usesSplitView: Bool, to router: Router) {
    guard router.usesSplitView != usesSplitView else { return }
    router.usesSplitView = usesSplitView
    if usesSplitView {
      normalizeRestoredState(in: router)
    }
  }

  static func normalizeRestoredState(in router: Router) {
    let visiblePath = router.selectedTabPath
    let hasHiddenPath = routeBuckets.contains { tab in
      tab != canonicalTab && !router[tab].isEmpty
    }
    guard router.selectedTab != canonicalTab || hasHiddenPath else { return }
    router.resetNavigationBoundary(
      pathsFor: routeBuckets,
      selecting: canonicalTab,
      path: visiblePath
    )
  }

  static func resetBoundary(in router: Router, path: [Destination] = []) {
    router.resetNavigationBoundary(
      pathsFor: routeBuckets,
      selecting: canonicalTab,
      path: path
    )
  }
}
