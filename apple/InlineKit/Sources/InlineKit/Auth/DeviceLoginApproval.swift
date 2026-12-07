import Foundation
import InlineConfig
import InlineProtocol
import LocalAuthentication
import Logger
import RealtimeV2

/// Scan to sign in, on the device that is already signed in: look up the
/// request behind a scanned code, then sign that device in. Declining sends
/// nothing; the request expires.
public enum DeviceLoginLink {
  /// Returns the text when it is a sign-in link from Inline's server, or nil.
  /// Nothing else is ever sent to the server, so scanning an unrelated code
  /// stays on this device.
  public static func parse(_ text: String) -> String? {
    let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
    guard trimmed.count <= 512,
          let components = URLComponents(string: trimmed),
          components.path == "/v1/auth/login",
          let host = components.host?.lowercased(),
          isInlineHost(host, scheme: components.scheme?.lowercased()),
          let capability = components.queryItems?.first(where: { $0.name == "capability" })?.value,
          (32 ... 128).contains(capability.count),
          capability.allSatisfy({ $0.isASCII && ($0.isLetter || $0.isNumber || $0 == "-" || $0 == "_") })
    else { return nil }
    return trimmed
  }

  private static func isInlineHost(_ host: String, scheme: String?) -> Bool {
    if scheme == "https", host == "api.inline.chat" { return true }
    #if DEBUG
    // Development servers: the same host the app talks to.
    if let realtimeHost = URLComponents(string: InlineConfig.realtimeServerURL)?.host?.lowercased(),
       host == realtimeHost || host == "localhost" || host == "127.0.0.1"
    {
      return scheme == "http" || scheme == "https"
    }
    #endif
    return false
  }
}

/// What the approving person sees about the device asking to sign in.
public struct DeviceLoginRequest: Equatable, Sendable {
  public let clientType: String
  public let deviceName: String?
  public let clientVersion: String?
  public let osVersion: String?
  public let startedAt: Date
  public let sameNetwork: Bool

  public init(
    clientType: String,
    deviceName: String?,
    clientVersion: String?,
    osVersion: String?,
    startedAt: Date,
    sameNetwork: Bool
  ) {
    self.clientType = clientType
    self.deviceName = deviceName
    self.clientVersion = clientVersion
    self.osVersion = osVersion
    self.startedAt = startedAt
    self.sameNetwork = sameNetwork
  }

  init(_ request: InlineProtocol.LoginRequest) {
    clientType = request.clientType
    deviceName = request.hasDeviceName ? request.deviceName : nil
    clientVersion = request.hasClientVersion ? request.clientVersion : nil
    osVersion = request.hasOsVersion ? request.osVersion : nil
    startedAt = Date(timeIntervalSince1970: TimeInterval(request.startedAt))
    sameNetwork = request.sameNetwork
  }

  /// "MacBook Pro", or the app when the device sent no name.
  public var title: String {
    cleanDeviceName ?? appName
  }

  /// "MacBook Pro · macOS 27.2"
  public var deviceDescription: String {
    [cleanDeviceName, osDescription].compactMap { $0 }.joined(separator: " · ")
  }

  /// Macs report their host name ("Mos-MacBook-Pro.local").
  private var cleanDeviceName: String? {
    guard var name = deviceName?.trimmingCharacters(in: .whitespacesAndNewlines), !name.isEmpty else { return nil }
    if name.lowercased().hasSuffix(".local") { name = String(name.dropLast(6)) }
    return name.isEmpty ? nil : name
  }

  /// "macOS 27.2" from "Version 27.2 (Build 27C5)" or "27.2".
  public var osDescription: String? {
    guard var version = osVersion?.trimmingCharacters(in: .whitespacesAndNewlines), !version.isEmpty else {
      return nil
    }
    if version.hasPrefix("Version ") { version = String(version.dropFirst(8)) }
    if let build = version.range(of: " (Build") { version = String(version[..<build.lowerBound]) }
    guard version.first?.isNumber == true else { return version }
    switch clientType {
    case "macos": return "macOS \(version)"
    case "ios": return (deviceName?.contains("iPad") == true ? "iPadOS " : "iOS ") + version
    default: return version
    }
  }

  public var appName: String {
    switch clientType {
    case "macos": String(localized: "Inline for Mac")
    case "ios": String(localized: "Inline for iPhone and iPad")
    case "cli": String(localized: "Inline CLI")
    case "web": String(localized: "Inline on the web")
    default: String(localized: "Inline")
    }
  }

  /// "Inline for Mac 1.9.0"
  public var appDescription: String {
    guard let clientVersion, !clientVersion.isEmpty else { return appName }
    return "\(appName) \(clientVersion)"
  }

  public var systemImage: String {
    switch clientType {
    case "macos": "laptopcomputer"
    case "ios": "ipad"
    case "cli": "terminal"
    default: "desktopcomputer"
    }
  }

  public var isCommandLine: Bool { clientType == "cli" }
}

public enum DeviceLoginApprovalFailure: Equatable, Sendable {
  /// The code was used, replaced by a newer one, or is too old.
  case expired
  /// A pasted link from another network. Anyone can send a link, so it must be
  /// scanned, or opened on the same network as the device that shows it.
  case differentNetwork
  /// Someone else is already signing that device in to another account.
  case otherAccount
  /// This device signed in under a day ago and isn't the account's first.
  case approverTooFresh
  /// This app or session can't approve sign-ins.
  case approverNotAllowed
  /// The connection dropped after Sign In was sent, so the device may be signed in.
  case outcomeUnknown
  case other(String)

  init(_ error: any Error) {
    switch error as? RealtimeDirectRpcError {
    case .timeout?, .commitOutcomeUnknown?:
      self = .outcomeUnknown
      return
    default:
      break
    }
    if case let .rpcError(_, message, _)? = error as? RealtimeDirectRpcError, let message {
      switch message {
      case "login_request_expired", "login_request_invalid":
        self = .expired
        return
      case "login_request_other_account":
        self = .otherAccount
        return
      case "approver_too_fresh":
        self = .approverTooFresh
        return
      case "approver_not_allowed":
        self = .approverNotAllowed
        return
      default:
        break
      }
    }
    self = .other(error.localizedDescription)
  }

  public var title: String {
    switch self {
    case .expired: String(localized: "Code Expired")
    case .differentNetwork: String(localized: "Scan the Code Instead")
    case .otherAccount: String(localized: "Can't Sign In")
    case .approverTooFresh: String(localized: "Use an Older Device")
    case .approverNotAllowed: String(localized: "Can't Sign In")
    case .outcomeUnknown: String(localized: "Check Your Devices")
    case .other: String(localized: "Couldn't Sign In")
    }
  }

  /// `thisDevice` is "iPhone", "iPad" or "Mac".
  public func message(thisDevice: String) -> String {
    switch self {
    case .expired:
      String(localized: "This code was already used or has expired. Use the new code on the other device.")
    case .differentNetwork:
      thisDevice == "Mac"
        ? String(
          localized: "That device is on another network. To make sure it's yours, scan its code with Inline on your iPhone."
        )
        : String(localized: "That device is on another network. To make sure it's yours, scan its code instead.")
    case .otherAccount:
      String(localized: "That device is already signing in to another account.")
    case .approverTooFresh:
      String(
        localized: "This \(thisDevice) signed in less than a day ago. To keep your account safe, link new devices from a device you've used longer, or sign in there with email."
      )
    case .approverNotAllowed:
      String(localized: "Link new devices from the Inline app on your iPhone, iPad, or Mac.")
    case .outcomeUnknown:
      String(
        localized: "The connection dropped, so the other device may already be signed in. Check the list of devices and sign it out if you don't want it."
      )
    case let .other(message):
      message
    }
  }
}

/// A session signed in less than a day ago can't sign out the others, so a
/// device approved by mistake can't lock the owner out (as in Telegram).
public enum SignOutOtherDevices {
  public static func isTooNew(_ error: any Error) -> Bool {
    if case let .rpcError(_, message, _)? = error as? RealtimeDirectRpcError { return message == "session_too_new" }
    return false
  }

  public static var tooNewTitle: String {
    String(localized: "Can't Sign Out Other Devices Yet")
  }

  /// `thisDevice` is "iPhone", "iPad" or "Mac".
  public static func tooNewMessage(thisDevice: String) -> String {
    String(
      localized: "This \(thisDevice) signed in less than a day ago. To keep your account safe, sign out other devices from one you've used longer."
    )
  }
}

@MainActor
public final class DeviceLoginApproval: ObservableObject {
  public enum Phase: Equatable {
    case loading
    case ready(DeviceLoginRequest)
    case approving(DeviceLoginRequest)
    case approved(DeviceLoginRequest, sessionId: Int64)
    case declined
    case failed(DeviceLoginApprovalFailure)
  }

  public let link: String
  /// The link was pasted rather than scanned. Anyone can send a link, so a
  /// pasted one only works on the same network as the device showing it; a
  /// scanned code proves that device is in front of the camera.
  public let pasted: Bool
  @Published public private(set) var phase: Phase

  private let log = Log.scoped("DeviceLoginApproval")
  private let authenticateOwner: @MainActor (String) async -> Bool

  public init(
    link: String,
    pasted: Bool = false,
    phase: Phase = .loading,
    authenticateOwner: (@MainActor (String) async -> Bool)? = nil
  ) {
    self.link = link
    self.pasted = pasted
    self.phase = phase
    self.authenticateOwner = authenticateOwner ?? { await Self.authenticateDeviceOwner(reason: $0) }
  }

  public var request: DeviceLoginRequest? {
    switch phase {
    case let .ready(request), let .approving(request), let .approved(request, _): request
    case .loading, .declined, .failed: nil
    }
  }

  public func load(realtime: RealtimeV2) async {
    phase = .loading
    do {
      let request = try await DeviceLoginRequest(realtime.getLoginRequest(link: link))
      phase = pasted && !request.sameNetwork ? .failed(.differentNetwork) : .ready(request)
    } catch {
      log.error("Could not load a device sign-in request", error: error)
      phase = .failed(DeviceLoginApprovalFailure(error))
    }
  }

  /// Signs the other device in. Returns the new session so the caller can offer Undo.
  /// - Parameter confirmOwner: ask for Face ID, Touch ID or the passcode first. iPhone asks
  ///   before opening the scanner instead.
  @discardableResult
  public func approve(realtime: RealtimeV2, confirmOwner: Bool) async -> Int64? {
    guard case let .ready(request) = phase else { return nil }
    phase = .approving(request)
    if confirmOwner {
      let reason = String(localized: "Sign in on \(request.title)")
      guard await authenticateOwner(reason) else {
        phase = .ready(request)
        return nil
      }
    }
    do {
      let session = try await realtime.acceptLoginRequest(link: link)
      phase = .approved(request, sessionId: session.id)
      return session.id
    } catch {
      log.error("Could not approve a device sign-in", error: error)
      phase = .failed(DeviceLoginApprovalFailure(error))
      return nil
    }
  }

  /// Closes without signing the device in. Nothing is sent: the request expires.
  public func decline() {
    phase = .declined
  }

  /// Signs the just-approved device back out.
  public static func undo(sessionId: Int64, realtime: RealtimeV2) async throws {
    _ = try await realtime.revokeSession(sessionId)
  }

  /// Face ID, Touch ID, or the device passcode. Devices with no passcode set
  /// can't confirm an owner, so they rely on the confirmation sheet alone.
  public static func authenticateDeviceOwner(reason: String) async -> Bool {
    let context = LAContext()
    var error: NSError?
    guard context.canEvaluatePolicy(.deviceOwnerAuthentication, error: &error) else {
      return (error as? LAError)?.code == .passcodeNotSet
    }
    do {
      return try await context.evaluatePolicy(.deviceOwnerAuthentication, localizedReason: reason)
    } catch {
      return false
    }
  }
}
