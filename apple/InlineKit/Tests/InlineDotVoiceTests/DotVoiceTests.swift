import Foundation
@testable import InlineDotVoice
import Testing

/// Data channel lines shaped like the 2026-12-04 live capture (ids and text
/// replaced). `turn.created` carries the first words; deltas append the .
private let conversation: [String] = [
  #"{"type":"session.started","session":{"id":"rtc_test","status":"active","expires_at":1796403958}}"#,
  #"{"event_id":"e1","type":"session.updated","session":{"id":"rtc_test","status":"active","expires_at":1796403958}}"#,
  #"{"type":"input_transcript.added","end_ms":1400,"item":{"id":"item_1","type":"input_transcript","text":" Hi,"},"start_ms":1200}"#,
  #"{"type":"turn.created","turn":{"id":"turn_u1","end_ms":1400,"role":"user","start_ms":1200,"transcript":" Hi,"}}"#,
  #"{"type":"turn.delta","delta":" can you","end_ms":1600,"start_ms":1400,"turn_id":"turn_u1"}"#,
  #"{"type":"turn.delta","delta":" hear me?","end_ms":1800,"start_ms":1600,"turn_id":"turn_u1"}"#,
  #"{"type":"turn.done","turn":{"id":"turn_u1","end_ms":1800,"role":"user","start_ms":1200,"transcript":" Hi, can you hear me?"}}"#,
  #"{"type":"output_transcript.added","end_ms":3300,"item":{"id":"item_2","type":"output_transcript","text":" Yes,"},"start_ms":3100}"#,
  #"{"type":"turn.created","turn":{"id":"turn_a1","end_ms":3300,"role":"assistant","start_ms":3100,"transcript":" Yes,"}}"#,
  #"{"type":"session.usage.updated","usage":{"audio_duration_ms":2000,"backend_model_usage":[]},"usage_limit":{"status":null,"reset_seconds":null}}"#,
  #"{"type":"turn.delta","delta":" loud and clear.","end_ms":3600,"start_ms":3300,"turn_id":"turn_a1"}"#,
  #"{"type":"turn.done","turn":{"id":"turn_a1","end_ms":3600,"role":"assistant","start_ms":3100,"transcript":" Yes, loud and clear."}}"#,
]

private func decode(_ line: String) -> DotVoiceEvent? {
  DotVoiceEvent.decode(Data(line.utf8))
}

@Suite struct DotVoiceEventTests {
  @Test func decodesCapturedShapes() {
    let events = conversation.compactMap(decode)
    #expect(events.count == conversation.count)
    #expect(events[0] == .sessionStarted(sessionID: "rtc_test"))
    #expect(events[1] == .sessionUpdated)
    #expect(events[2] == .transcriptAdded(speaker: .you, text: " Hi,"))
    #expect(events[3] == .turnCreated(DotVoiceTurn(id: "turn_u1", speaker: .you, transcript: " Hi,", startMs: 1200, endMs: 1400)))
    #expect(events[4] == .turnDelta(turnID: "turn_u1", text: " can you"))
    #expect(events[7] == .transcriptAdded(speaker: .dot, text: " Yes,"))
    #expect(events[9] == .usage(audioDurationMs: 2000))
  }

  @Test func decodesApplicationEventsAndClose() {
    #expect(decode(#"{"type":"application.event","event":{"type":"application.bem.attached","session_id":"s1"}}"#) == .attached(sessionID: "s1"))
    #expect(decode(#"{"type":"application.event","event":{"type":"error","error":{"code":"dot_paused"}}}"#) == .applicationError(code: "dot_paused"))
    #expect(decode(#"{"type":"session.closed","reason":"expired"}"#) == .sessionClosed(reason: "expired"))
  }

  @Test func unknownAndBrokenPayloadsDoNotThrow() {
    #expect(decode(#"{"type":"session.something_new","x":1}"#) == .unknown(type: "session.something_new"))
    #expect(decode(#"{"type":"turn.done","turn":{"id":7}}"#) == nil)
    #expect(decode(#"{"type":"turn.done"}"#) == .unknown(type: "turn.done"))
    #expect(decode("not json") == nil)
    #expect(decode(#"{"no_type":true}"#) == nil)
  }
}

@Suite struct DotVoiceTranscriptTests {
  @Test func replaysAConversation() {
    var transcript = DotVoiceTranscript()
    for event in conversation.compactMap(decode) {
      transcript.apply(event)
    }
    #expect(transcript.lines.map(\.speaker) == [.you, .dot])
    #expect(transcript.lines.map(\.text) == ["Hi, can you hear me?", "Yes, loud and clear."])
    #expect(transcript.lines.allSatisfy { $0.isFinal })
    #expect(transcript.liveLine == nil)
  }

  @Test func showsTheLineBeingSpoken() {
    var transcript = DotVoiceTranscript()
    for event in conversation.prefix(5).compactMap(decode) {
      transcript.apply(event)
    }
    #expect(transcript.liveLine?.text == "Hi, can you")
    #expect(transcript.liveLine?.speaker == .you)
  }

  @Test func doneWithoutCreatedStillAddsTheLine() {
    var transcript = DotVoiceTranscript()
    transcript.apply(.turnDone(DotVoiceTurn(id: "t", speaker: .dot, transcript: " Hello.", startMs: 0, endMs: 900)))
    #expect(transcript.lines.map(\.text) == ["Hello."])
    let tearDown1 = transcript.apply(.turnDelta(turnID: "t", text: " late"))
    #expect(tearDown1 == false)
  }
}

@Suite struct DotVoiceCallStateTests {
  private let t0 = Date(timeIntervalSince1970: 1_000)

  private func connecting() -> DotVoiceCallState {
    var state = DotVoiceCallState()
    state.apply(.start)
    state.apply(.offerReady)
    return state
  }

  @Test func goesLiveOnlyWithPeerAndSession() {
    var state = connecting()
    #expect(state.phase == .connecting)
    state.apply(.peerConnected, now: t0)
    #expect(state.phase == .connecting)
    state.apply(.event(.sessionStarted(sessionID: nil)), now: t0.addingTimeInterval(0.5))
    #expect(state.phase == .live)
    #expect(state.connectedAt == t0.addingTimeInterval(0.5))
    #expect(state.connectedDurationMs(now: t0.addingTimeInterval(10.5)) == 10_000)
  }

  @Test func sessionCanStartBeforeThePeerReportsConnected() {
    var state = connecting()
    state.apply(.event(.sessionStarted(sessionID: nil)))
    state.apply(.peerConnected)
    #expect(state.phase == .live)
  }

  @Test func hangUpEndsThroughEnding() {
    var state = connecting()
    state.apply(.peerConnected)
    state.apply(.event(.sessionStarted(sessionID: nil)))
    let tearDown2 = state.apply(.hangUp)
    #expect(tearDown2)
    #expect(state.phase == .ending)
    // Our own close shows up as a closed channel; it must not count as remote.
    let tearDown3 = state.apply(.dataChannelClosed)
    #expect(tearDown3 == false)
    state.apply(.stopped)
    #expect(state.phase == .ended(.hungUp))
    let tearDown4 = state.apply(.hangUp)
    #expect(tearDown4 == false)
  }

  @Test func remoteCloseAndFailuresEndTheCall() {
    var closed = connecting()
    closed.apply(.peerConnected)
    closed.apply(.event(.sessionStarted(sessionID: nil)))
    let tearDown5 = closed.apply(.event(.sessionClosed(reason: "expired")))
    #expect(tearDown5)
    #expect(closed.phase == .ended(.remoteClosed(reason: "expired")))

    var lost = connecting()
    lost.apply(.peerConnected)
    lost.apply(.event(.sessionStarted(sessionID: nil)))
    let tearDown6 = lost.apply(.peerFailed)
    #expect(tearDown6)
    #expect(lost.phase == .ended(.failed(.connectionLost)))

    var timedOut = connecting()
    let tearDown7 = timedOut.apply(.connectTimedOut)
    #expect(tearDown7)
    #expect(timedOut.phase == .ended(.failed(.connectTimeout)))
  }

  @Test func timeoutAfterLiveIsIgnored() {
    var state = connecting()
    state.apply(.peerConnected)
    state.apply(.event(.sessionStarted(sessionID: nil)))
    let tearDown8 = state.apply(.connectTimedOut)
    #expect(tearDown8 == false)
    #expect(state.phase == .live)
  }

  @Test func eventsFeedTranscriptUsageAndErrors() {
    var state = connecting()
    for event in conversation.compactMap(decode) {
      state.apply(.event(event))
    }
    state.apply(.event(.applicationError(code: "x")))
    #expect(state.transcript.lines.count == 2)
    #expect(state.audioDurationMs == 2000)
    #expect(state.lastServerError == "x")
    #expect(state.dotIsSpeaking == false)
  }
}

@Suite struct DotVoicePeerOfferTests {
  /// The offer must look like the ChatGPT app's, and fit a widget call
  /// payload (UTF-8 JSON, 4 KiB) for the no-protocol-change prototype.
  @Test func offerHasAudioAndDataChannelAndFitsAWidgetCall() async throws {
    let peer = DotVoicePeer(sendsAudio: false)
    defer { peer.close() }
    let sdp = try await peer.makeOffer()
    #expect(sdp.hasPrefix("v=0"))
    // Swift sees "\r\n" as one Character, so match m-lines without the newline.
    #expect(sdp.contains("m=audio "))
    #expect(sdp.contains("a=sendrecv"))
    #expect(sdp.contains("m=application ") && sdp.contains("webrtc-datachannel"))
    #expect(sdp.contains("opus/48000"))
    let payload = try JSONSerialization.data(withJSONObject: ["sdp": sdp])
    print("dot voice offer: \(sdp.utf8.count) bytes, widget payload \(payload.count) bytes")
    #expect(payload.count <= 4096, "widget payload is \(payload.count) bytes")
  }
}
