import AVFAudio
import Foundation
import Logger
import Observation

/// One voice call with a ChatGPT Dot.
///
/// The app is the WebRTC peer and talks to OpenAI directly; `signaler`
/// carries only call setup to whoever holds the ChatGPT token. Use one
/// instance per call: `start()`, then `hangUp()`. Don't start one during an
/// Inline Grid call; both would drive the audio device.
@MainActor
@Observable
public final class DotVoiceCall {
  public private(set) var state = DotVoiceCallState()

  /// Mutes the outgoing audio; the call stays up.
  public var isMuted = false {
    didSet { peer?.isMicrophoneEnabled = !isMuted }
  }

  @ObservationIgnored private let signaler: any DotVoiceSignaler
  @ObservationIgnored private let microphoneAccess: @Sendable () async -> Bool
  @ObservationIgnored private let connectTimeout: Duration
  @ObservationIgnored private var peer: DotVoicePeer?
  @ObservationIgnored private var callID: String?
  @ObservationIgnored private var tasks: [Task<Void, Never>] = []
  @ObservationIgnored private var stopSent = false

  private static let log = Log.scoped("DotVoiceCall")

  /// - Parameters:
  ///   - connectTimeout: From the offer to a live session. Creating a call
  ///     took about 6 s and attaching up to 19 s in the 2026-12 probes;
  ///     `session.started` arrives before attach returns.
  public init(
    signaler: any DotVoiceSignaler,
    connectTimeout: Duration = .seconds(30),
    microphoneAccess: @escaping @Sendable () async -> Bool = DotVoiceCall.requestMicrophoneAccess
  ) {
    self.signaler = signaler
    self.connectTimeout = connectTimeout
    self.microphoneAccess = microphoneAccess
  }

  public nonisolated static func requestMicrophoneAccess() async -> Bool {
    await AVAudioApplication.requestRecordPermission()
  }

  /// Runs setup: microphone, offer, call creation, answer. The call goes
  /// live later, on `session.started` over a connected peer.
  public func start() async {
    apply(.start)
    guard state.phase == .preparing else { return }

    guard await microphoneAccess() else {
      apply(.fail(.microphoneDenied))
      return
    }
    guard state.phase == .preparing else { return }

    let peer = DotVoicePeer()
    peer.isMicrophoneEnabled = !isMuted
    self.peer = peer
    tasks.append(Task { [weak self] in
      for await signal in peer.signals {
        self?.handle(signal)
      }
    })

    let offer: String
    do {
      offer = try await peer.makeOffer()
    } catch {
      Self.log.error("offer failed", error: error)
      apply(.fail(.peer(String(describing: error))))
      return
    }
    apply(.offerReady)
    guard state.phase == .connecting else { return }
    let timeout = connectTimeout
    tasks.append(Task { [weak self] in
      try? await Task.sleep(for: timeout)
      guard !Task.isCancelled else { return }
      self?.apply(.connectTimedOut)
    })

    let answer: DotVoiceAnswer
    do {
      answer = try await signaler.startCall(offerSDP: offer)
    } catch {
      Self.log.error("start call failed", error: error)
      apply(.fail(.signaling(String(describing: error))))
      return
    }
    callID = answer.callID
    // Hung up or timed out while ChatGPT was allocating the call: stop it now.
    guard state.phase == .connecting else {
      await sendStop()
      return
    }

    do {
      try await peer.applyAnswer(answer.sdp)
    } catch {
      Self.log.error("answer rejected", error: error)
      apply(.fail(.peer(String(describing: error))))
      return
    }

    if answer.needsAttach {
      let signaler = signaler
      tasks.append(Task {
        do {
          try await signaler.attach(callID: answer.callID)
        } catch {
          // The session may still go live; the connect timeout covers it.
          Self.log.warning("attach failed: \(error)")
        }
      })
    }
  }

  /// Hangs up and tells ChatGPT the call is over.
  public func hangUp() async {
    guard apply(.hangUp) else { return }
    await sendStop()
    apply(.stopped)
  }

  private func handle(_ signal: DotVoicePeerSignal) {
    switch signal {
    case .connected: apply(.peerConnected)
    case .failed: apply(.peerFailed)
    case .channelOpen: break
    case .channelClosed: apply(.dataChannelClosed)
    case let .message(data):
      guard let event = DotVoiceEvent.decode(data) else { return }
      if case let .unknown(type) = event {
        Self.log.debug("unhandled event \(type)")
      }
      apply(.event(event))
    }
  }

  /// Applies an input and tears down when the call just ended. Returns
  /// whether teardown started.
  @discardableResult
  private func apply(_ input: DotVoiceCallState.Input) -> Bool {
    let tearDown = state.apply(input)
    guard tearDown else { return false }
    closePeer()
    if case let .ended(reason) = state.phase {
      Self.log.info("call ended: \(reason)")
      // The other side ended it or it failed: still free the call, since a
      // Dot holds one voice call at a time.
      Task { await self.sendStop() }
    }
    return true
  }

  private func closePeer() {
    tasks.forEach { $0.cancel() }
    tasks.removeAll()
    peer?.close()
    peer = nil
  }

  private func sendStop() async {
    guard let callID, !stopSent else { return }
    stopSent = true
    do {
      try await signaler.stop(callID: callID, connectedMs: state.connectedDurationMs())
    } catch {
      Self.log.warning("stop failed: \(error)")
    }
  }
}
