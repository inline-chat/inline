import Foundation

/// Live transcript of a Dot voice call, built from `turn.*` events.
///
/// `input_transcript.added` and `output_transcript.added` carry the same
/// words as `turn.delta`, so only turn events change the transcript. The
/// speaker comes from the live turn's role: the transcript ChatGPT stores
/// after the call labels every line `user`.
public struct DotVoiceTranscript: Sendable, Equatable {
  public struct Line: Sendable, Equatable, Identifiable {
    public var id: String
    public var speaker: DotVoiceSpeaker
    /// Raw text as sent, with leading spaces on each word.
    public var rawText: String
    /// Whether `turn.done` arrived.
    public var isFinal: Bool
    public var startMs: Int?
    public var endMs: Int?

    /// Text for display.
    public var text: String { rawText.trimmingCharacters(in: .whitespacesAndNewlines) }
  }

  public private(set) var lines: [Line] = []

  public init() {}

  /// The line still being spoken, if any.
  public var liveLine: Line? { lines.last(where: { !$0.isFinal }) }

  /// Applies an event; returns whether the transcript changed.
  @discardableResult
  public mutating func apply(_ event: DotVoiceEvent) -> Bool {
    switch event {
    case let .turnCreated(turn):
      if let index = index(of: turn.id) {
        lines[index].rawText = turn.transcript
        return true
      }
      lines.append(
        Line(
          id: turn.id,
          speaker: turn.speaker,
          rawText: turn.transcript,
          isFinal: false,
          startMs: turn.startMs,
          endMs: turn.endMs
        )
      )
      return true
    case let .turnDelta(turnID, text):
      guard let index = index(of: turnID), !lines[index].isFinal else { return false }
      lines[index].rawText += text
      return true
    case let .turnDone(turn):
      let line = Line(
        id: turn.id,
        speaker: turn.speaker,
        rawText: turn.transcript,
        isFinal: true,
        startMs: turn.startMs,
        endMs: turn.endMs
      )
      if let index = index(of: turn.id) {
        lines[index] = line
      } else {
        lines.append(line)
      }
      return true
    default:
      return false
    }
  }

  private func index(of id: String) -> Int? {
    lines.lastIndex(where: { $0.id == id })
  }
}
