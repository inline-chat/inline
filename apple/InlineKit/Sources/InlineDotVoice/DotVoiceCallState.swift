import Foundation

/// Why a Dot voice call failed.
public enum DotVoiceFailure: Sendable, Equatable {
  case microphoneDenied
  /// The local peer could not make an offer or apply the answer.
  case peer(String)
  /// Creating the call failed (ChatGPT refused it, or the relay is down).
  case signaling(String)
  /// No live session within the connect timeout.
  case connectTimeout
  /// The media connection failed after the call was live.
  case connectionLost
}

/// How a call ended.
public enum DotVoiceEndReason: Sendable, Equatable {
  /// This side hung up.
  case hungUp
  /// ChatGPT ended the session (`session.closed`, or the data channel closed).
  case remoteClosed(reason: String?)
  case failed(DotVoiceFailure)
}

public enum DotVoiceCallPhase: Sendable, Equatable {
  case idle
  /// Asking for the microphone and making the offer.
  case preparing
  /// Offer sent; waiting for the answer, the media connection and `session.started`.
  case connecting
  case live
  /// Hanging up: closing the peer and stopping the call.
  case ending
  case ended(DotVoiceEndReason)

  public var isActive: Bool {
    switch self {
    case .preparing, .connecting, .live, .ending: true
    case .idle, .ended: false
    }
  }
}

/// Everything a call UI shows, as a pure value. `DotVoiceCall` feeds it
/// inputs; tests drive it directly.
public struct DotVoiceCallState: Sendable, Equatable {
  public enum Input: Sendable, Equatable {
    case start
    case offerReady
    case peerConnected
    case peerFailed
    case dataChannelClosed
    case event(DotVoiceEvent)
    case connectTimedOut
    case fail(DotVoiceFailure)
    case hangUp
    case stopped
  }

  public private(set) var phase: DotVoiceCallPhase = .idle
  public private(set) var transcript = DotVoiceTranscript()
  /// When the call went live; the stop request reports time since then.
  public private(set) var connectedAt: Date?
  /// Audio time ChatGPT has counted, from `session.usage.updated`.
  public private(set) var audioDurationMs = 0
  /// Last `application.event` error code, for diagnostics.
  public private(set) var lastServerError: String?
  /// Whether the Dot is speaking now (its turn has no `turn.done` yet).
  public var dotIsSpeaking: Bool { transcript.liveLine?.speaker == .dot }

  private var peerConnected = false
  private var sessionStarted = false

  public init() {}

  /// Applies an input. Returns `true` when the call just reached a phase that
  /// needs teardown (`ending`, or `ended` straight from an active phase).
  @discardableResult
  public mutating func apply(_ input: Input, now: Date = Date()) -> Bool {
    if case .ended = phase { return false }
    switch input {
    case .start:
      guard phase == .idle else { return false }
      phase = .preparing
    case .offerReady:
      guard phase == .preparing else { return false }
      phase = .connecting
    case .peerConnected:
      peerConnected = true
      goLiveIfReady(now: now)
    case .peerFailed:
      return end(phase == .live ? .failed(.connectionLost) : .failed(.peer("connection failed")))
    case .dataChannelClosed:
      guard phase != .ending else { return false }
      return end(.remoteClosed(reason: nil))
    case let .event(event):
      return apply(event, now: now)
    case .connectTimedOut:
      guard phase == .preparing || phase == .connecting else { return false }
      return end(.failed(.connectTimeout))
    case let .fail(failure):
      return end(.failed(failure))
    case .hangUp:
      guard phase.isActive, phase != .ending else { return false }
      phase = .ending
      return true
    case .stopped:
      guard phase == .ending else { return false }
      phase = .ended(.hungUp)
    }
    return false
  }

  /// Milliseconds connected, for the stop request.
  public func connectedDurationMs(now: Date = Date()) -> Int? {
    connectedAt.map { max(0, Int(now.timeIntervalSince($0) * 1000)) }
  }

  private mutating func apply(_ event: DotVoiceEvent, now: Date) -> Bool {
    switch event {
    case .sessionStarted:
      sessionStarted = true
      goLiveIfReady(now: now)
    case let .sessionClosed(reason):
      guard phase != .ending else { return false }
      return end(.remoteClosed(reason: reason))
    case let .usage(ms):
      audioDurationMs = ms
    case let .applicationError(code):
      lastServerError = code ?? "unknown"
    default:
      transcript.apply(event)
    }
    return false
  }

  private mutating func goLiveIfReady(now: Date) {
    guard peerConnected, sessionStarted, phase == .connecting else { return }
    phase = .live
    connectedAt = now
  }

  private mutating func end(_ reason: DotVoiceEndReason) -> Bool {
    let wasActive = phase.isActive
    phase = .ended(reason)
    return wasActive
  }
}
