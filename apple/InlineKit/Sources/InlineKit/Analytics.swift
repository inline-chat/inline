import Auth
import InlineConfig
import Logger
import Sentry

public final class Analytics: Sendable {
  // public static let shared = Analytics()

  private init() {}

  private static let log = Log.scoped("Analytics")

  #if DEBUG || DEBUG_BUILD
  static let debugBuild = true
  #else
  static let debugBuild = false
  #endif

  static let runInDebugBuilds = false

  private static func bundleString(for key: String) -> String? {
    guard let value = Bundle.main.object(forInfoDictionaryKey: key) as? String else { return nil }
    let trimmed = value.trimmingCharacters(in: .whitespacesAndNewlines)
    return trimmed.isEmpty ? nil : trimmed
  }

  private static func sentryReleaseName() -> String? {
    guard let version = bundleString(for: "CFBundleShortVersionString") else { return nil }
    return "inline-apple@\(version)"
  }

  private static func sentryDist() -> String? {
    bundleString(for: "CFBundleVersion")
  }

  private static func sentryCommit() -> String? {
    bundleString(for: "InlineCommit")
  }

  /// Starts Sentry
  @MainActor
  public static func start(identifyAuthenticatedUser: Bool = true) {
    if debugBuild, !runInDebugBuilds {
      log.trace("Analytics: debug build, skipping start")
      // `--performance-log` prints the performance events instead of sending them.
      if ProcessInfo.processInfo.arguments.contains("--performance-log") { PerformanceMonitor.shared.start() }
      return
    }

    // Before Sentry; `start` says why.
    PerformanceMonitor.shared.start()

    let releaseName = sentryReleaseName()
    let dist = sentryDist()
    let commit = sentryCommit()

    SentrySDK.start { options in
      options.dsn = InlineConfig.SentryDSN
      options.debug = false
      options.tracesSampleRate = 0.1
      options.enableFileIOTracing = false
      options.swiftAsyncStacktraces = true
      options.enableLogs = true
      options.beforeSendLog = { @Sendable log in PerformanceTrace.withoutPersonalDetails(log) }
      options.releaseName = releaseName
      options.dist = dist
      #if os(macOS)
      let hangDetectionDelay = options.appHangTimeoutInterval
      // Sentry calls this on its hang detector's thread while the main thread is blocked, so it must not take on the
      // caller's isolation.
      options.beforeSend = { @Sendable event in
        HangReportContext.shared.annotate(event, detectionDelay: hangDetectionDelay)
        return event
      }
      #endif
      leaveOutKlipy(options)
    }

    SentrySDK.configureScope { scope in
      if let version = bundleString(for: "CFBundleShortVersionString") {
        scope.setTag(value: version, key: "app_version")
      }
      if let dist {
        scope.setTag(value: dist, key: "app_build")
      }
      if let commit {
        scope.setTag(value: commit, key: "app_commit")
      }
    }

    PerformanceMonitor.shared.receiveSystemReports()

    log.info("Analytics: starting")

    // IF AUTHed
    if identifyAuthenticatedUser, Auth.shared.getIsLoggedIn() {
      Task {
        log.trace("Analytics: identifying user")
        await Self.identify()
      }
    }
  }

  #if os(macOS)
  /// Tags hang reports with whether the app was visible, active and throttled, and with the front window and screen.
  /// Call once the app has launched.
  @MainActor
  public static func observeHangContext() {
    guard SentrySDK.isEnabled else { return }
    HangReportContext.shared.startObserving()
  }

  /// Tells hang reports that a window now shows another screen. Cheap: call it on every route change.
  @MainActor
  public static func hangScreenChanged() {
    HangReportContext.shared.screenChanged()
  }
  #endif

  /// Sentry notes the address of every request and adds headers of its own to it. KLIPY's addresses hold Inline's
  /// key and the words someone searched for, so nothing about them is kept, and only Inline's server gets the headers.
  /// Sentry has one `beforeSend`: call this after setting it, and events from elsewhere still go through that one.
  static func leaveOutKlipy(_ options: Options) {
    options.tracePropagationTargets = [InlineConfig.integrationsServerURL]
    options.beforeBreadcrumb = { Klipy.isAddress($0.data?["url"] as? String) ? nil : $0 }
    options.beforeSendSpan = { Klipy.isAddress($0.data["url"] as? String) ? nil : $0 }
    let earlier = options.beforeSend
    options.beforeSend = { event in
      if Klipy.isAddress(event.request?.url) { return nil }
      guard let earlier else { return event }
      return earlier(event)
    }
  }

  /// Identifies the user in Sentry by fetching the current user from the database
  public static func identify() async {
    guard SentrySDK.isEnabled else { return }
    guard let userId = Auth.shared.getCurrentUserId() else { return }

    // Never treat the process-local compatibility store as account data. The user ID is already
    // authoritative from Auth; richer profile fields can be attached after persistent admission.
    guard AppDatabase.shared.isPersistent else {
      identify(userId: userId, email: nil, name: nil, username: nil)
      return
    }

    // Fetch current user from database
    let currentUser = try? await AppDatabase.shared.reader.read { db in
      try User.fetchOne(db, id: userId)
    }

    if let currentUser {
      // All the info
      identify(userId: userId, email: currentUser.email, name: currentUser.fullName, username: currentUser.username)
    } else {
      // Just the ID
      identify(userId: userId, email: nil, name: nil, username: nil)
    }

    log.trace("Analytics: identified user")
  }

  /// Clears the user from Sentry
  public static func logout() {
    if SentrySDK.isEnabled {
      SentrySDK.setUser(nil)
    }
    log.trace("Analytics: logged out")
  }

  /// Identifies the user in Sentry
  public static func identify(userId: Int64, email: String?, name: String?, username: String?) {
    guard SentrySDK.isEnabled else { return }

    let user = Sentry.User()
    user.userId = String(userId)
    user.email = email
    user.name = name
    user.username = username
    SentrySDK.setUser(user)
  }
}
