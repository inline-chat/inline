import Auth
import InlineKit
import InlineUI
import SwiftUI

/// iPad onboarding: scan this iPad's code with Inline on an iPhone to sign in.
struct DeviceLinkOnboardingPanel: View {
  @EnvironmentObject private var nav: OnboardingNavigation
  @EnvironmentObject private var mainViewRouter: MainViewRouter
  @Environment(\.auth) private var auth

  var body: some View {
    DeviceLinkSignInPanel(onSignedIn: signedIn)
  }

  /// Same finish as a code sign-in in Code.swift.
  private func signedIn(_ result: VerifyCode) {
    guard let accountMutationToken = result.accountMutationToken,
          (try? auth.handle.validateAccountMutation(accountMutationToken)) != nil
    else { return }
    Analytics.identify(
      userId: result.userId,
      email: result.user.email,
      name: result.user.anyName,
      username: result.user.username
    )
    if result.user.firstName == nil || result.user.firstName?.isEmpty == true || result.user.pendingSetup == true {
      nav.push(.profile(userId: result.userId))
    } else {
      nav.reset()
      mainViewRouter.setRoute(route: .main)
    }
  }
}
