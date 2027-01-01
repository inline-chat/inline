import Foundation
import RealtimeV2

/// The server refuses to sign out other devices from one signed in less than a day ago, so someone
/// who just got into an account can't lock its owner out. The owner can confirm by email instead.
public enum SignOutOtherDevices {
  public enum Refusal: Sendable {
    /// A link to confirm is in the account's email.
    case checkEmail
    case wait

    public init?(_ error: any Error) {
      guard case let .rpcError(_, message, _)? = error as? RealtimeDirectRpcError else { return nil }
      switch message {
      case "session_too_new_check_email": self = .checkEmail
      case "session_too_new": self = .wait
      default: return nil
      }
    }

    public var title: String {
      switch self {
      case .checkEmail: String(localized: "Check Your Email")
      case .wait: String(localized: "Can't Sign Out Other Devices Yet")
      }
    }

    public var message: String {
      switch self {
      case .checkEmail: String(localized: "Open the link we sent you to sign out that device.")
      case .wait: String(localized: "Wait 24 hours after signing in, or use a device that's been signed in longer.")
      }
    }
  }
}
