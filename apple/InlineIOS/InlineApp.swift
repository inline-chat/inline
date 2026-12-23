import Auth
import CoreSpotlight
import Foundation
import InlineGrid
import InlineKit
import Logger
import Sentry
import SwiftUI
import UIKit

@main
struct InlineApp: App {
  @UIApplicationDelegateAdaptor(AppDelegate.self) var appDelegate

  init() {
    // SwiftUI can construct the root database before UIApplicationDelegate did-finish-launching.
    // Enable crash reporting first and identify only after persistent storage is admitted.
    Analytics.start(identifyAuthenticatedUser: false)
    InlineShortcuts.registerNavigation(routerRegistry: appDelegate.sceneRouterRegistry)
    InlineShortcuts.updateAppShortcutParameters()
  }

  var body: some Scene {
    WindowGroup {
      #if DEBUG
      if TimelineHarnessRootView.isRequested {
        TimelineHarnessRootView()
      } else if PeerInfoHarnessRootView.isRequested {
        PeerInfoHarnessRootView()
      } else {
        InlineSceneRoot(appDelegate: appDelegate)
      }
      #else
      InlineSceneRoot(appDelegate: appDelegate)
      #endif
    }
    .commands {
      if #available(iOS 26.0, *), IPadNavigationLane.isPadDevice {
        IPadCommands()
      }
    }
  }
}

private extension Router {
  /// The screen in front as performance numbers are grouped by it. Beside a list on iPad, the chat counts.
  var performanceScreen: PerformanceMonitor.Screen {
    switch selectedTabPath.last {
    case nil, .chats, .archived, .spaces, .space: .home
    case let destination?: destination.chatPeer == nil ? .other : .chat
    }
  }
}

private struct InlineSceneRoot: View {
  private static let sceneMigrationKey = "ios.navigation.didMigrateToSceneStorage.v1"

  @ObservedObject private var appDelegate: AppDelegate

  @State private var router: Router
  @StateObject private var themeManager = ThemeManager.shared
  @State private var sceneID = UUID()
  @State private var didRestoreScene = false
  @State private var returningFromBackground = false
  @ObservedObject private var auth = Auth.shared
  @SceneStorage("ios.navigation.routerState.v1") private var routerState: Data?
  @Environment(\.scenePhase) private var scenePhase
  @Environment(\.horizontalSizeClass) private var horizontalSizeClass
  @Environment(\.verticalSizeClass) private var verticalSizeClass

  init(appDelegate: AppDelegate) {
    _appDelegate = ObservedObject(wrappedValue: appDelegate)
    let shouldRestoreLegacyState = !UserDefaults.standard.bool(forKey: Self.sceneMigrationKey)
    let router = Router(
      initialTab: .allChats,
      persistence: .externallyManaged,
      restoresPersistedState: shouldRestoreLegacyState
    )
    // iPad is in the split view at every size; other devices join it once the scene has a size.
    router.usesSplitView = IPadNavigationLane.isPadDevice
    _router = State(initialValue: router)
  }

  /// The scene's navigation lane, from its size: an iPhone Duo moves between the two as it folds.
  private var usesSplitView: Bool {
    IPadNavigationLane.usesSplitView(
      horizontalSizeClass: horizontalSizeClass,
      verticalSizeClass: verticalSizeClass
    )
  }

  var body: some View {
    InlineRootView()
      .background(SceneNotificationWindowProbe { window in
        appDelegate.sceneRouterRegistry.attachWindow(window, sceneID: sceneID)
        router.windowScene = window?.windowScene
      })
      .environment(\.auth, Auth.shared)
      .environment(\.transactions, Transactions.shared)
      .environment(router)
      .focusedSceneValue(\.iPadSceneCommandGate, usesSplitView
        ? IPadSceneCommandGate(registry: appDelegate.sceneRouterRegistry, sceneID: sceneID)
        : nil)
      .environmentObject(themeManager)
      .appDatabase(AppDatabase.shared)
      .environmentObject(appDelegate.notificationHandler)
      .environmentObject(appDelegate.nav)
      .environmentObject(INUserSettings.current.notification)
      .onOpenURL { url in
        if ProviderSignInCoordinator.shared.canHandle(url) {
          Task { await ProviderSignInCoordinator.shared.handleCallback(url) }
        } else if InlineDeepLink.isCurrentAppScheme(url.scheme),
           ConnectorOAuthCallback(url: url) != nil {
          router.presentedSheet = .connectors(callbackURL: url.absoluteString)
        } else {
          _ = appDelegate.handleDeepLink(url, router: router)
        }
      }
      .onContinueUserActivity(CSSearchableItemActionType) { activity in
        guard let url = ChatSpotlightID.deepLink(for: activity, currentUserID: Auth.getCurrentUserId())?.url
        else { return }
        _ = appDelegate.handleDeepLink(url, router: router)
      }
      .onAppear {
        router.usesSplitView = usesSplitView
        restoreSceneIfNeeded()
        appDelegate.sceneRouterRegistry.register(
          router,
          sceneID: sceneID,
          isActive: scenePhase == .active,
          accountUserID: auth.currentUserId
        )
        synchronizeUserSettings()
      }
      .onDisappear {
        appDelegate.sceneRouterRegistry.unregister(sceneID)
      }
      .onReceive(AppDatabase.shared.translationPreferences.notices.receive(on: DispatchQueue.main)) { notice in
        guard scenePhase == .active else { return }
        ToastManager.shared.showToast(notice.message, type: notice.isError ? .error : .info)
      }
      .onReceive(NotificationCenter.default.publisher(for: ReplyThreadRedirect.notification)) { notification in
        guard let redirect = notification.object as? ReplyThreadRedirect else { return }
        router.redirectThread(redirect)
      }
      .onChange(of: auth.isLoggedIn) { _, isLoggedIn in
        // Signing in while the app is open: start tracking bot access right away.
        if isLoggedIn {
          AgentGrantStore.shared.start()
          StickerLibraryStore.shared.start()
          GifStore.shared.start()
        }
      }
      .onChange(of: scenePhase) { _, newValue in
        if newValue == .active {
          appDelegate.sceneRouterRegistry.activate(sceneID)
          synchronizeUserSettings()
          ExtensionHealth.flush()
          // Which bots this person can reach: decides composers, mentions and search.
          if auth.isLoggedIn {
            AgentGrantStore.shared.start()
            StickerLibraryStore.shared.start()
            GifStore.shared.start()
          }
          // After a real trip to the background (not Control Center or a
          // permission prompt), renew Grid presence and reconnect media now
          // rather than at the next heartbeat. A process that never opened
          // Grid has no runtime.
          if returningFromBackground, auth.isLoggedIn, let grid = GridRuntime.existing {
            Task { await grid.applicationDidWake() }
          }
          returningFromBackground = false
        } else {
          appDelegate.sceneRouterRegistry.deactivate(sceneID)
          Task { await NotificationSyncCleaner.shared.flush() }
          if newValue == .background {
            returningFromBackground = true
          }
        }
      }
      .onChange(of: auth.currentUserId) { oldValue, newValue in
        appDelegate.sceneRouterRegistry.accountDidChange(from: oldValue, to: newValue)
        if newValue != nil {
          appDelegate.resumePendingSpaceJoin(router: router)
        }
      }
      .onChange(of: usesSplitView) { _, newValue in
        guard didRestoreScene else { return }
        IPadNavigationLane.apply(newValue, to: router)
      }
      .onChange(of: router.persistenceRevision) { _, _ in
        guard didRestoreScene else { return }
        PerformanceMonitor.shared.show(router.performanceScreen)
        routerState = router.encodedPersistentState()
      }
      .alert(
        "Couldn’t join space",
        isPresented: Binding(
          get: { appDelegate.spaceJoinErrorMessage != nil },
          set: { presented in
            if !presented { appDelegate.dismissSpaceJoinError() }
          }
        )
      ) {
        Button("OK", role: .cancel) {
          appDelegate.dismissSpaceJoinError()
        }
      } message: {
        Text(appDelegate.spaceJoinErrorMessage ?? "")
      }
  }

  private func restoreSceneIfNeeded() {
    guard !didRestoreScene else { return }
    didRestoreScene = true
    if let routerState {
      _ = router.restorePersistentState(from: routerState)
    }
    if router.usesSplitView {
      IPadNavigationLane.normalizeRestoredState(in: router)
    }
    PerformanceMonitor.shared.show(router.performanceScreen)
    routerState = router.encodedPersistentState()
    UserDefaults.standard.set(true, forKey: Self.sceneMigrationKey)
  }

  private func synchronizeUserSettings() {
    guard scenePhase == .active else { return }

    Task {
      await INUserSettings.current.refresh(reason: .authenticatedScene)
    }
  }
}

/// Reads the actual scene's presentation tree, including chat-owned sheets.
private struct SceneNotificationWindowProbe: UIViewRepresentable {
  let onWindowChange: (UIWindow?) -> Void

  func makeUIView(context: Context) -> ProbeView {
    let view = ProbeView()
    view.isUserInteractionEnabled = false
    view.onWindowChange = onWindowChange
    return view
  }

  func updateUIView(_ view: ProbeView, context: Context) {
    view.onWindowChange = onWindowChange
    onWindowChange(view.window)
  }

  final class ProbeView: UIView {
    var onWindowChange: ((UIWindow?) -> Void)?
    override func didMoveToWindow() {
      super.didMoveToWindow()
      onWindowChange?(window)
    }
  }
}
