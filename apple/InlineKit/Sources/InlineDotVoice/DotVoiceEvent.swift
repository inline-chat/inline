import Foundation

/// Who is speaking in a Dot voice call.
public enum DotVoiceSpeaker: Sendable, Equatable {
  /// The person on the call (`role: user`).
  case you
  /// The Dot (`role: assistant`).
  case dot
  /// A role ChatGPT adds later.
  case other(String)

  init(role: String) {
    switch role {
    case "user": self = .you
    case "assistant": self = .dot
    default: self = .other(role)
    }
  }
}

/// One turn of speech as the `oai-events` data channel reports it.
public struct DotVoiceTurn: Sendable, Equatable {
  public var id: String
  public var speaker: DotVoiceSpeaker
  /// Transcript so far (`turn.created`) or final (`turn.done`). Words arrive
  /// with their leading space, as ChatGPT sends them.
  public var transcript: String
  /// Session audio clock, in milliseconds.
  public var startMs: Int?
  public var endMs: Int?
}

/// A server event on the `oai-events` data channel of a Dot voice call.
///
/// The client never sends on this channel; audio goes over the WebRTC track.
/// Shapes follow the 2026-12-04 live capture. Unknown types decode to
/// `.unknown` so a new server event never breaks a call.
public enum DotVoiceEvent: Sendable, Equatable {
  case sessionStarted(sessionID: String?)
  case sessionUpdated
  case sessionWarmed
  /// The server ended the session (`reason` such as `expired`).
  case sessionClosed(reason: String?)
  /// A few words of speech, before they join a turn.
  case transcriptAdded(speaker: DotVoiceSpeaker, text: String)
  case turnCreated(DotVoiceTurn)
  case turnDelta(turnID: String, text: String)
  case turnDone(DotVoiceTurn)
  /// Every ~15 s: audio time used so far.
  case usage(audioDurationMs: Int)
  /// `application.event` → `application.bem.attached`.
  case attached(sessionID: String?)
  /// `application.event` → `error`, with its code.
  case applicationError(code: String?)
  case unknown(type: String)

  /// Decodes one data channel message. Returns `nil` for non-JSON or
  /// untyped payloads.
  public static func decode(_ data: Data) -> DotVoiceEvent? {
    guard let raw = try? JSONDecoder().decode(Raw.self, from: data), let type = raw.type else {
      return nil
    }
    switch type {
    case "session.started": return .sessionStarted(sessionID: raw.session?.id)
    case "session.updated": return .sessionUpdated
    case "session.warmed": return .sessionWarmed
    case "session.closed": return .sessionClosed(reason: raw.reason)
    case "input_transcript.added":
      return .transcriptAdded(speaker: .you, text: raw.item?.text ?? "")
    case "output_transcript.added":
      return .transcriptAdded(speaker: .dot, text: raw.item?.text ?? "")
    case "turn.created":
      return raw.turn.map { .turnCreated($0.model) } ?? .unknown(type: type)
    case "turn.delta":
      guard let turnID = raw.turn_id else { return .unknown(type: type) }
      return .turnDelta(turnID: turnID, text: raw.delta ?? "")
    case "turn.done":
      return raw.turn.map { .turnDone($0.model) } ?? .unknown(type: type)
    case "session.usage.updated":
      return .usage(audioDurationMs: raw.usage?.audio_duration_ms ?? 0)
    case "application.event":
      switch raw.event?.type {
      case "application.bem.attached": return .attached(sessionID: raw.event?.session_id)
      case "error": return .applicationError(code: raw.event?.error?.code)
      default: return .unknown(type: "application.event/\(raw.event?.type ?? "?")")
      }
    default:
      return .unknown(type: type)
    }
  }

  // Wire shape; every field optional so a missing one degrades to `.unknown`.
  // swiftlint:disable identifier_name
  private struct Raw: Decodable {
    var type: String?
    var reason: String?
    var session: Session?
    var item: Item?
    var turn: Turn?
    var turn_id: String?
    var delta: String?
    var usage: Usage?
    var event: AppEvent?

    struct Session: Decodable { var id: String? }
    struct Item: Decodable { var text: String? }
    struct Usage: Decodable { var audio_duration_ms: Int? }
    struct AppEvent: Decodable {
      var type: String?
      var session_id: String?
      var error: AppError?
    }
    struct AppError: Decodable { var code: String? }
    struct Turn: Decodable {
      var id: String
      var role: String
      var transcript: String?
      var start_ms: Int?
      var end_ms: Int?

      var model: DotVoiceTurn {
        DotVoiceTurn(
          id: id,
          speaker: DotVoiceSpeaker(role: role),
          transcript: transcript ?? "",
          startMs: start_ms,
          endMs: end_ms
        )
      }
    }
  }
  // swiftlint:enable identifier_name
}
