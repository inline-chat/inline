#if DEBUG
import InlineKit
import InlineUI
import SwiftUI

/// Debug builds only: the scan-to-sign-in screens for
/// `--peerinfo-harness --peerinfo-harness-case device-link-…` (see
/// `DeviceLinkDebugFixture.Case`), with a fixed code and request. Nothing reaches the server.
struct DeviceLinkHarnessCase: View {
  let harnessCase: DeviceLinkDebugFixture.Case

  @StateObject private var onboarding = OnboardingNavigation()
  @StateObject private var mainViewRouter = MainViewRouter()

  init(harnessCase: DeviceLinkDebugFixture.Case) {
    self.harnessCase = harnessCase
    // Before the panel's task starts, so it shows the fixture code.
    DeviceLinkSignIn.harnessCode = DeviceLinkDebugFixture.code
  }

  var body: some View {
    content
      .environmentObject(onboarding)
      .environmentObject(mainViewRouter)
  }

  @ViewBuilder
  private var content: some View {
    switch harnessCase {
      case .getStarted:
        GetStarted()
      case .settings:
        NavigationStack { AccountSessionsSettingsView() }
      case .scanner, .approval:
        NavigationStack { AccountSessionsSettingsView() }
          .sheet(isPresented: .constant(true)) {
            LinkDeviceSheet(
              approval: harnessCase == .approval ? DeviceLinkDebugFixture.approval() : nil,
              onApproved: { _, _ in }
            )
          }
    }
  }
}
#endif
