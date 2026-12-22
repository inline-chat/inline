import SwiftUI

/// Host for the UI test bundle; the steps drive other apps by bundle identifier. Launched with
/// `share …`, it opens the share sheet instead (see `ShareSheetHost`).
@main
struct DriverHostApp: App {
  var body: some Scene {
    WindowGroup {
      let arguments = Array(ProcessInfo.processInfo.arguments.dropFirst())
      if arguments.first == "share" {
        ShareSheetHost(arguments: Array(arguments.dropFirst()))
      } else {
        Text("VerifyDriver")
      }
    }
  }
}
