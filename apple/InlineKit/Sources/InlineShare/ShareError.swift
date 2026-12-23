import Foundation
import InlineKit
import InlineProtocol
import RealtimeV2

enum ShareError: Error, Equatable {
  case unreadable(name: String)
  case tooLarge(name: String, limit: Int64)
  case videoFailed(name: String)
  case signedOut
  case unexpectedReply
}

/// Why a share did not reach every chat.
struct ShareDeliveryError: Error {
  let underlying: any Error
  /// The file that failed, if it was one.
  var fileID: UUID?
  /// Chats that have everything.
  var delivered: Set<Int64> = []
  /// Chats still missing something.
  var undelivered: Set<Int64> = []
}

/// A failure as the person sees it.
public struct ShareFailure: Equatable, Identifiable, Sendable {
  public let id = UUID()
  public let title: String
  public let message: String
  public let canRetry: Bool
  /// Whether the rest can be sent without the file that failed.
  public internal(set) var canLeaveFileOut = false

  public static func == (lhs: Self, rhs: Self) -> Bool {
    lhs.title == rhs.title && lhs.message == rhs.message && lhs.canRetry == rhs.canRetry
  }

  init(title: String, message: String, canRetry: Bool) {
    self.title = title
    self.message = message
    self.canRetry = canRetry
  }

  /// `deliveredCount` of `chatCount` chats already have everything. Trying again is always safe:
  /// every message keeps its random ID, so the server never stores one twice.
  /// `fileName`: the file that failed, if it was one.
  init(_ error: any Error, fileName: String? = nil, deliveredCount: Int = 0, chatCount: Int = 1) {
    let failure = Self.describe(error, fileName: fileName)
    guard deliveredCount > 0 else {
      self = failure
      return
    }
    self.init(
      title: String(localized: "Sent to \(deliveredCount) of \(chatCount) chats"),
      message: failure.message,
      canRetry: failure.canRetry
    )
  }

  /// Whether the file itself is the problem, so the others may go without it. Not so for the
  /// connection, the sign-in or a busy server.
  static func isAboutFile(_ error: any Error) -> Bool {
    switch error {
    case ShareError.signedOut, ShareError.unexpectedReply, NativeMediaUploadError.unauthenticated: false
    case let RealtimeDirectRpcError.rpcError(errorCode, _, _): errorCode != .rateLimit
    case is RealtimeDirectRpcError: false
    default: true
    }
  }

  private static func describe(_ error: any Error, fileName: String?) -> ShareFailure {
    switch error {
    case let ShareError.tooLarge(name, limit):
      .init(
        title: String(localized: "File Too Large"),
        message: String(localized: "\(name) is too large. Maximum size is \(limit.formatted(.byteCount(style: .file)))."),
        canRetry: false
      )
    case let ShareError.unreadable(name):
      .init(
        title: String(localized: "Couldn't Read File"),
        message: String(localized: "\(name) couldn't be read. If it's in iCloud, check your connection and try again."),
        canRetry: true
      )
    case let ShareError.videoFailed(name):
      .init(
        title: String(localized: "Couldn't Prepare Video"),
        message: String(localized: "\(name) couldn't be prepared for sending."),
        canRetry: true
      )
    case ShareError.signedOut, NativeMediaUploadError.unauthenticated, RealtimeDirectRpcError.notAuthorized:
      signedOut
    case RealtimeDirectRpcError.notConnected, RealtimeDirectRpcError.timeout,
         RealtimeDirectRpcError.commitOutcomeUnknown:
      .init(
        title: String(localized: "Connection Error"),
        message: String(localized: "Inline could not connect. Check your connection and try again."),
        canRetry: true
      )
    case RealtimeDirectRpcError.capacityExceeded:
      busy
    case let RealtimeDirectRpcError.rpcError(errorCode, message, _):
      if errorCode == .rateLimit {
        busy
      } else {
        .init(
          title: String(localized: "Share Failed"),
          // The server's own words for this one tell a person nothing.
          message: errorCode == .internalError
            ? String(localized: "Something went wrong. Try again.")
            : message ?? String(localized: "The server rejected the message."),
          canRetry: true
        )
      }
    default:
      .init(
        title: String(localized: "Share Failed"),
        message: fileName.map { String(localized: "\($0) couldn't be prepared for sending.") }
          ?? String(localized: "Something went wrong. Try again."),
        canRetry: true
      )
    }
  }

  static var signedOut: ShareFailure {
    .init(
      title: String(localized: "Sign In Required"),
      message: String(localized: "Open Inline and sign in, then share again."),
      canRetry: false
    )
  }

  private static var busy: ShareFailure {
    .init(
      title: String(localized: "Inline Is Busy"),
      message: String(localized: "Too many requests. Wait a moment and try again."),
      canRetry: true
    )
  }
}
