#if DEBUG
import Foundation

/// Debug builds only: the scan-to-sign-in screens for the `--peerinfo-harness`
/// device-link cases, with a fixed code and request. Nothing reaches the server.
public enum DeviceLinkDebugFixture {
  public enum Case: String, CaseIterable, Sendable {
    /// Sign-in screen with the QR code (iPad and Mac).
    case getStarted = "device-link-get-started"
    /// Settings › Devices with Link a Device.
    case settings = "device-link-settings"
    /// Link a Device before a code is scanned (iOS) or pasted (Mac).
    case scanner = "device-link-scanner"
    /// "Sign in on MacBook Pro?"
    case approval = "device-link-approval"

    public var title: String {
      switch self {
        case .getStarted: "Scan to Sign In"
        case .settings: "Devices"
        case .scanner: "Link a Device"
        case .approval: "Approve Sign-In"
      }
    }
  }

  public static var requested: Case? {
    let arguments = CommandLine.arguments
    guard let index = arguments.firstIndex(of: "--peerinfo-harness-case"), index + 1 < arguments.count else {
      return nil
    }
    return Case(rawValue: arguments[index + 1])
  }

  /// Not a real capability: the server has never issued it.
  public static let link = "https://api.inline.chat/v1/auth/login?capability=c2NyZWVuc2hvdC1maXh0dXJlLW5vdC1hLXJlYWwtY29kZQ"

  public static var code: InlineProtocolDeviceLinkCode {
    InlineProtocolDeviceLinkCode(link: link, verificationCode: "482913", expiresAt: Date().addingTimeInterval(600))
  }

  public static var request: DeviceLoginRequest {
    DeviceLoginRequest(
      clientType: "macos",
      deviceName: "MacBook Pro",
      clientVersion: "1.9.0",
      osVersion: "Version 27.2 (Build 27C52)",
      startedAt: Date(),
      sameNetwork: true
    )
  }

  @MainActor
  public static func approval(pasted: Bool = false) -> DeviceLoginApproval {
    DeviceLoginApproval(link: link, pasted: pasted, phase: .ready(request), authenticateOwner: { _ in true })
  }
}
#endif
