import SwiftUI

/// Host for the UI test bundle only; the steps drive other apps by bundle identifier.
@main
struct DriverHostApp: App {
  var body: some Scene {
    WindowGroup { Text("VerifyDriver") }
  }
}
