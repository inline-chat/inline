import Foundation
internal import LiveKitWebRTC

/// What the WebRTC peer reports, in order, on `DotVoicePeer.signals`.
enum DotVoicePeerSignal: Sendable, Equatable {
  case connected
  case failed
  case channelOpen
  case channelClosed
  case message(Data)
}

/// The WebRTC side of a Dot voice call: one peer connection shaped like the
/// ChatGPT app's (an `oai-events` data channel plus one send/receive audio
/// transceiver, no ICE servers; OpenAI answers ICE-lite).
///
/// WebRTC objects are thread-safe and call back on their own signaling
/// thread, so this class is not actor-isolated: completion handlers formed
/// here run wherever WebRTC calls them, and everything the call UI needs
/// leaves through `signals`, which keeps WebRTC's order.
final class DotVoicePeer: NSObject, @unchecked Sendable {
  static let dataChannelLabel = "oai-events"

  let signals: AsyncStream<DotVoicePeerSignal>
  private let continuation: AsyncStream<DotVoicePeerSignal>.Continuation
  private let factory: LKRTCPeerConnectionFactory
  private var peerConnection: LKRTCPeerConnection!
  private var dataChannel: LKRTCDataChannel?
  private let audioTrack: LKRTCAudioTrack?

  /// - Parameter sendsAudio: `false` builds the same offer with no microphone
  ///   track, for tests that must not open an input device.
  init(sendsAudio: Bool = true) {
    Self.initializeWebRTC
    (signals, continuation) = AsyncStream.makeStream(bufferingPolicy: .unbounded)
    factory = LKRTCPeerConnectionFactory()
    if sendsAudio {
      let constraints = LKRTCMediaConstraints(mandatoryConstraints: nil, optionalConstraints: nil)
      let source = factory.audioSource(with: constraints)
      audioTrack = factory.audioTrack(with: source, trackId: "dot-voice-mic")
    } else {
      audioTrack = nil
    }
    super.init()

    let configuration = LKRTCConfiguration()
    configuration.sdpSemantics = .unifiedPlan
    configuration.iceServers = []
    configuration.bundlePolicy = .maxBundle
    configuration.rtcpMuxPolicy = .require
    let constraints = LKRTCMediaConstraints(mandatoryConstraints: nil, optionalConstraints: nil)
    peerConnection = factory.peerConnection(with: configuration, constraints: constraints, delegate: self)

    let channel = peerConnection.dataChannel(forLabel: Self.dataChannelLabel, configuration: LKRTCDataChannelConfiguration())
    channel?.delegate = self
    dataChannel = channel

    let transceiverInit = LKRTCRtpTransceiverInit()
    transceiverInit.direction = .sendRecv
    if let audioTrack {
      transceiverInit.streamIds = ["dot-voice"]
      peerConnection.addTransceiver(with: audioTrack, init: transceiverInit)
    } else {
      peerConnection.addTransceiver(of: .audio, init: transceiverInit)
    }
  }

  private static let initializeWebRTC: Void = {
    _ = LKRTCInitializeSSL()
  }()

  /// Creates the offer and sets it as the local description. Returns its SDP.
  /// Candidates are not gathered first: OpenAI's ICE-lite side learns this
  /// peer's address from its connectivity checks, as with the browser client.
  func makeOffer() async throws -> String {
    let constraints = LKRTCMediaConstraints(mandatoryConstraints: nil, optionalConstraints: nil)
    let peerConnection = peerConnection!
    let sdp: String = try await withCheckedThrowingContinuation { continuation in
      peerConnection.offer(for: constraints) { description, error in
        if let description {
          continuation.resume(returning: description.sdp)
        } else {
          continuation.resume(throwing: PeerError("offer: \(error.map(String.init(describing:)) ?? "no description")"))
        }
      }
    }
    try await setDescription(LKRTCSessionDescription(type: .offer, sdp: sdp), local: true)
    return sdp
  }

  func applyAnswer(_ sdp: String) async throws {
    try await setDescription(LKRTCSessionDescription(type: .answer, sdp: sdp), local: false)
  }

  var isMicrophoneEnabled: Bool {
    get { audioTrack?.isEnabled ?? false }
    set { audioTrack?.isEnabled = newValue }
  }

  /// Closes the data channel and the peer connection. Safe to call twice.
  func close() {
    dataChannel?.delegate = nil
    dataChannel?.close()
    dataChannel = nil
    peerConnection.close()
    continuation.finish()
  }

  private func setDescription(_ description: LKRTCSessionDescription, local: Bool) async throws {
    let peerConnection = peerConnection!
    try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
      let done: @Sendable (Error?) -> Void = { error in
        if let error {
          continuation.resume(throwing: PeerError("\(local ? "local" : "remote") description: \(error)"))
        } else {
          continuation.resume()
        }
      }
      if local {
        peerConnection.setLocalDescription(description, completionHandler: done)
      } else {
        peerConnection.setRemoteDescription(description, completionHandler: done)
      }
    }
  }

  struct PeerError: Error, CustomStringConvertible {
    var description: String
    init(_ description: String) { self.description = description }
  }
}

extension DotVoicePeer: LKRTCPeerConnectionDelegate {
  func peerConnection(_: LKRTCPeerConnection, didChange state: LKRTCPeerConnectionState) {
    switch state {
    case .connected: continuation.yield(.connected)
    case .failed: continuation.yield(.failed)
    default: break
    }
  }

  func peerConnection(_: LKRTCPeerConnection, didChange _: LKRTCSignalingState) {}
  func peerConnection(_: LKRTCPeerConnection, didAdd _: LKRTCMediaStream) {}
  func peerConnection(_: LKRTCPeerConnection, didRemove _: LKRTCMediaStream) {}
  func peerConnectionShouldNegotiate(_: LKRTCPeerConnection) {}
  func peerConnection(_: LKRTCPeerConnection, didChange _: LKRTCIceConnectionState) {}
  func peerConnection(_: LKRTCPeerConnection, didChange _: LKRTCIceGatheringState) {}
  func peerConnection(_: LKRTCPeerConnection, didGenerate _: LKRTCIceCandidate) {}
  func peerConnection(_: LKRTCPeerConnection, didRemove _: [LKRTCIceCandidate]) {}
  func peerConnection(_: LKRTCPeerConnection, didOpen _: LKRTCDataChannel) {}
}

extension DotVoicePeer: LKRTCDataChannelDelegate {
  func dataChannelDidChangeState(_ dataChannel: LKRTCDataChannel) {
    switch dataChannel.readyState {
    case .open: continuation.yield(.channelOpen)
    case .closed: continuation.yield(.channelClosed)
    default: break
    }
  }

  func dataChannel(_: LKRTCDataChannel, didReceiveMessageWith buffer: LKRTCDataBuffer) {
    continuation.yield(.message(buffer.data))
  }
}
