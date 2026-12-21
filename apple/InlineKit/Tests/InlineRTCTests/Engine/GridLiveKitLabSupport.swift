#if os(macOS)
import Atomics
import AVFoundation
import CoreAudio
import CryptoKit
import Foundation
import LiveKit

@testable import InlineRTC

/// Opt-in lab: the real session, audio engine, RTC engine and LiveKit driver against a LiveKit server
/// on loopback. Run it with `scripts/e2e/grid-livekit-lab.sh`.
enum GridLiveKitLab {
  static let serverBinary = ProcessInfo.processInfo.environment["GRID_LIVEKIT_SERVER"]
  static let cliBinary = ProcessInfo.processInfo.environment["GRID_LIVEKIT_CLI"]
  static var isEnabled: Bool { serverBinary != nil }

  /// WebRTC takes one physical audio device per process, so every scenario shares one session, as the
  /// app does. The device is in memory: no microphone or speaker is ever opened.
  static let session = InlineRTCSession(
    audioDriver: LiveKitGridAUHALAudioDriver(
      audioDevice: MacGridAUHALAudioDevice(directionFactory: GridLabAudio.directionFactory)
    ),
    permissionDriver: TestGridMicrophonePermissionDriver(),
    rtcDriver: LiveKitGridRTCDriver(),
    captureCooldown: .milliseconds(200)
  )

  static func report(_ line: String) {
    print("LAB \(line)")
  }
}

/// What the in-memory microphone and speaker saw.
final class GridLabAudio: @unchecked Sendable {
  static let shared = GridLabAudio()

  private let lock = NSLock()
  private var peak: Float = 0
  private var runningInputs = 0
  private var runningOutputs = 0
  private var mostInputs = 0
  private var mostOutputs = 0

  /// The loudest sample played since the last call.
  func takePlayoutPeak() -> Float {
    lock.withLock {
      defer { peak = 0 }
      return peak
    }
  }

  var running: (inputs: Int, outputs: Int) { lock.withLock { (runningInputs, runningOutputs) } }
  var most: (inputs: Int, outputs: Int) { lock.withLock { (mostInputs, mostOutputs) } }

  fileprivate func played(_ value: Float) { lock.withLock { peak = max(peak, value) } }

  fileprivate func changed(input: Bool, by delta: Int) {
    lock.withLock {
      if input {
        runningInputs += delta
        mostInputs = max(mostInputs, runningInputs)
      } else {
        runningOutputs += delta
        mostOutputs = max(mostOutputs, runningOutputs)
      }
    }
  }

  static let directionFactory = MacGridAUHALDirectionFactory(
    makeInput: { device, delegate in GridLabDirection(device: device, delegate: delegate, isInput: true) },
    makeOutput: { device, delegate in GridLabDirection(device: device, delegate: delegate, isInput: false) }
  )
}

/// Stands in for one Core Audio direction: a 10 ms clock that feeds speech-shaped sound to WebRTC, or
/// pulls its playout, through the same bridge the hardware callbacks use.
private final class GridLabDirection: MacGridAUHALDirectionControlling, @unchecked Sendable {
  let device: MacGridAudioDevice
  let latencyNanoseconds: UInt64 = 15_000_000
  private let bridge: MacGridWebRTCAudioBridge?
  private let delegate: any CustomAudioDeviceDelegate
  private let isInput: Bool
  private let sampleRate: Double
  private let queue: DispatchQueue
  private let lock = NSLock()
  private var timer: DispatchSourceTimer?
  private var running = false
  private var startedAt: UInt64 = 0
  private var producedFrames: UInt64 = 0
  private var callbacks: UInt64 = 0
  private var latestCallback: UInt64 = 0
  private var latestHostTime: UInt64 = 0
  private var errors: UInt64 = 0
  private var lastStatus: OSStatus = noErr

  init(device: MacGridAudioDevice, delegate: any CustomAudioDeviceDelegate, isInput: Bool) {
    self.device = device
    self.delegate = delegate
    self.isInput = isInput
    bridge = delegate as? MacGridWebRTCAudioBridge
    sampleRate = isInput ? device.inputStreamFormat?.sampleRate ?? device.sampleRate : 48_000
    queue = DispatchQueue(label: "chat.inline.grid.lab.\(isInput ? "input" : "output")", qos: .userInteractive)
  }

  deinit { try? stop(operation: "deinit") }

  var isRunning: Bool { lock.withLock { running } }

  func start(operation _: String, timeout _: TimeInterval) throws {
    let started = lock.withLock {
      guard !running else { return false }
      running = true
      startedAt = AudioGetCurrentHostTime()
      producedFrames = 0
      return true
    }
    guard started else { return }
    GridLabAudio.shared.changed(input: isInput, by: 1)
    queue.sync { tick() }
    let timer = DispatchSource.makeTimerSource(flags: .strict, queue: queue)
    timer.schedule(deadline: .now() + .milliseconds(10), repeating: .milliseconds(10), leeway: .milliseconds(1))
    timer.setEventHandler { [weak self] in self?.tick() }
    lock.withLock { self.timer = timer }
    timer.resume()
  }

  func stop(operation _: String) throws {
    let stopped: DispatchSourceTimer? = lock.withLock {
      guard running else { return nil }
      running = false
      defer { timer = nil }
      return timer
    }
    guard let stopped else { return }
    stopped.cancel()
    GridLabAudio.shared.changed(input: isInput, by: -1)
  }

  /// Delivers every 10 ms slice that is due, so a late timer catches up instead of losing sound.
  private func tick() {
    let slice = UInt64(sampleRate / 100)
    while true {
      let due: (hostTime: UInt64, firstFrame: UInt64)? = lock.withLock {
        guard running else { return nil }
        let offset = UInt64(Double(producedFrames) / sampleRate * 1_000_000_000)
        let hostTime = startedAt + AudioConvertNanosToHostTime(offset)
        guard hostTime <= AudioGetCurrentHostTime() else { return nil }
        defer { producedFrames += slice }
        return (hostTime, producedFrames)
      }
      guard let due else { return }
      var timestamp = AudioTimeStamp()
      timestamp.mHostTime = due.hostTime
      timestamp.mSampleTime = Double(due.firstFrame)
      timestamp.mFlags = [.hostTimeValid, .sampleTimeValid]
      let status = isInput
        ? capture(frames: slice, from: due.firstFrame, timestamp: timestamp)
        : play(frames: slice, timestamp: timestamp)
      lock.withLock {
        callbacks += 1
        latestCallback = AudioGetCurrentHostTime()
        latestHostTime = due.hostTime
        lastStatus = status
        if status != noErr { errors += 1 }
      }
    }
  }

  private func capture(frames: UInt64, from first: UInt64, timestamp: AudioTimeStamp) -> OSStatus {
    guard let bridge else { return kAudio_ParamError }
    // A voice-like pitch with four syllables a second, so noise suppression keeps it.
    let samples = (0 ..< frames).map { index -> Float in
      let time = Double(first + index) / sampleRate
      let pitch = 2 * Double.pi * 180 * time
      let voice = sin(pitch) + 0.5 * sin(2 * pitch) + 0.35 * sin(5 * pitch) + 0.2 * sin(11 * pitch)
      let syllable = max(0, sin(2 * Double.pi * 4 * time))
      return Float(voice * syllable * 0.2)
    }
    return samples.withUnsafeBufferPointer { buffer in
      bridge.deliverNativeRecordedData(
        samples: buffer.baseAddress!,
        frameCount: UInt32(frames),
        timestamp: timestamp,
        actionFlags: [],
        busNumber: 1
      )
    }
  }

  private func play(frames: UInt64, timestamp: AudioTimeStamp) -> OSStatus {
    var samples = [Int16](repeating: 0, count: Int(frames) * 2)
    var flags = AudioUnitRenderActionFlags()
    var timestamp = timestamp
    let status = samples.withUnsafeMutableBytes { bytes -> OSStatus in
      var list = AudioBufferList(
        mNumberBuffers: 1,
        mBuffers: AudioBuffer(
          mNumberChannels: 2, mDataByteSize: UInt32(bytes.count), mData: bytes.baseAddress
        )
      )
      return withUnsafeMutablePointer(to: &flags) { flags in
        withUnsafePointer(to: &timestamp) { timestamp in
          delegate.getPlayoutData(
            CustomAudioDeviceIOContext(
              actionFlags: flags, timestamp: timestamp, inputBusNumber: 0, frameCount: UInt32(frames)
            ),
            outputData: &list
          )
        }
      }
    }
    let loudest = samples.reduce(Int32(0)) { max($0, abs(Int32($1))) }
    GridLabAudio.shared.played(Float(loudest) / Float(Int16.max))
    return status
  }

  func health() -> MacGridAUHALDirectionHealth {
    lock.withLock {
      let age = AudioConvertHostTimeToNanos(AudioGetCurrentHostTime() - latestCallback) / 1_000_000
      return MacGridAUHALDirectionHealth(
        device: device,
        audioUnitDeviceID: device.id,
        isStarted: running,
        callbackCount: callbacks,
        frameCount: producedFrames,
        lastCallbackFrameCount: UInt32(sampleRate / 100),
        callbackAgeMilliseconds: callbacks == 0 ? nil : age,
        hostTimestampCallbackCount: callbacks,
        hostTimestampMissingCount: 0,
        hostTimestampRegressionCount: 0,
        latestPhysicalHostTime: callbacks == 0 ? nil : latestHostTime,
        callbackErrorCount: errors,
        cannotDoInCurrentContextCount: 0,
        parameterErrorCount: 0,
        otherCallbackErrorCount: errors,
        physicalRenderErrorCount: isInput ? 0 : nil,
        physicalCannotDoCount: isInput ? 0 : nil,
        bridgePublicationErrorCount: isInput ? errors : nil,
        packetizerPendingFrameCount: isInput ? bridge?.capturePacketizerPendingFrameCount : nil,
        packetizerTimestampDiscontinuityCount: isInput ? bridge?.captureTimestampDiscontinuityCount : nil,
        packetizerContinuousFrameCount: isInput ? bridge?.capturePacketizerContinuousFrameCount : nil,
        outputSilenceFlagCallbackCount: isInput ? nil : 0,
        latestOutputCallbackWasSilence: isInput ? nil : false,
        latencyMilliseconds: 15,
        lastStatus: lastStatus
      )
    }
  }
}

/// A LiveKit server of our own on loopback that a scenario can freeze, kill and restart.
final class GridLabServer {
  static let port = 17_880
  static let key = "gridlabkey"
  static let secret = "gridlabsecretgridlabsecretgridlabsecret"
  static let url = URL(string: "ws://127.0.0.1:\(port)")!

  private var process: Process?

  deinit { kill() }

  func start() async throws {
    let process = Process()
    process.executableURL = URL(fileURLWithPath: GridLiveKitLab.serverBinary!)
    process.arguments = ["--config-body", """
    port: \(Self.port)
    bind_addresses: ["127.0.0.1"]
    keys: {\(Self.key): \(Self.secret)}
    logging: {level: warn}
    rtc:
      tcp_port: 0
      udp_port: \(Self.port + 2)
      node_ip: 127.0.0.1
      enable_loopback_candidate: true
      interfaces: {includes: [lo0]}
    room: {empty_timeout: 30, departure_timeout: 2}
    """]
    let log = FileManager.default.temporaryDirectory.appendingPathComponent("grid-lab-server.log")
    if !FileManager.default.fileExists(atPath: log.path) {
      FileManager.default.createFile(atPath: log.path, contents: nil)
    }
    let handle = try FileHandle(forWritingTo: log)
    try handle.seekToEnd()
    process.standardOutput = handle
    process.standardError = handle
    try process.run()
    self.process = process
    for _ in 0 ..< 100 {
      var request = URLRequest(url: URL(string: "http://127.0.0.1:\(Self.port)/")!)
      request.timeoutInterval = 1
      if (try? await URLSession.shared.data(for: request)) != nil { return }
      try await Task.sleep(for: .milliseconds(50))
    }
    throw GridLabError.timedOut("LiveKit server start")
  }

  func freeze() { if let process { Darwin.kill(process.processIdentifier, SIGSTOP) } }
  func thaw() { if let process { Darwin.kill(process.processIdentifier, SIGCONT) } }

  func kill() {
    guard let process else { return }
    Darwin.kill(process.processIdentifier, SIGKILL)
    process.waitUntilExit()
    self.process = nil
  }

  /// The grants and five-minute lifetime our server mints.
  static func token(room: String, identity: String, lifetime: TimeInterval = 300, admin: Bool = false) -> String {
    let now = Date().timeIntervalSince1970
    let video: [String: Any] = admin
      ? ["room": room, "roomAdmin": true, "roomList": true]
      : ["room": room, "roomJoin": true, "canPublish": true, "canSubscribe": true, "canPublishData": false,
         "canUpdateOwnMetadata": true]
    let claims: [String: Any] = [
      "iss": key, "sub": identity, "nbf": Int(now - 5), "exp": Int(now + lifetime), "video": video,
    ]
    func encode(_ data: Data) -> String {
      data.base64EncodedString().replacingOccurrences(of: "+", with: "-")
        .replacingOccurrences(of: "/", with: "_").replacingOccurrences(of: "=", with: "")
    }
    let header = encode(Data(#"{"alg":"HS256","typ":"JWT"}"#.utf8))
    let body = encode(try! JSONSerialization.data(withJSONObject: claims))
    let signature = HMAC<SHA256>.authenticationCode(
      for: Data("\(header).\(body)".utf8), using: SymmetricKey(data: Data(secret.utf8))
    )
    return "\(header).\(body).\(encode(Data(signature)))"
  }

  static func credentials(
    _ target: InlineRTCSessionID, identity: String, lifetime: TimeInterval = 300
  ) -> InlineRTCCredentials {
    InlineRTCCredentials(
      target: target,
      serverURL: url,
      participantIdentity: identity,
      token: token(room: target.rawValue, identity: identity, lifetime: lifetime),
      expiresAt: Date().addingTimeInterval(lifetime)
    )
  }

  /// Who the server says is in a room. A room that does not exist has nobody in it.
  static func participants(in room: String) async -> [String] {
    let reply = await call("ListParticipants", room: room, body: ["room": room])
    return ((reply?["participants"] as? [[String: Any]]) ?? []).compactMap { $0["identity"] as? String }.sorted()
  }

  static func remove(_ identity: String, from room: String) async {
    _ = await call("RemoveParticipant", room: room, body: ["room": room, "identity": identity])
  }

  private static func call(_ method: String, room: String, body: [String: String]) async -> [String: Any]? {
    var request = URLRequest(url: URL(string: "http://127.0.0.1:\(port)/twirp/livekit.RoomService/\(method)")!)
    request.httpMethod = "POST"
    request.timeoutInterval = 2
    request.setValue("application/json", forHTTPHeaderField: "Content-Type")
    request.setValue("Bearer \(token(room: room, identity: "admin", admin: true))", forHTTPHeaderField: "Authorization")
    request.httpBody = try? JSONSerialization.data(withJSONObject: body)
    guard let (data, _) = try? await URLSession.shared.data(for: request) else { return nil }
    return try? JSONSerialization.jsonObject(with: data) as? [String: Any]
  }
}

/// Another person in the room, from a separate process that publishes real Opus audio.
final class GridLabSpeaker {
  private let process = Process()

  init(room: String) throws {
    guard let cli = GridLiveKitLab.cliBinary else { throw GridLabError.timedOut("no GRID_LIVEKIT_CLI") }
    process.executableURL = URL(fileURLWithPath: cli)
    process.arguments = [
      "--url", GridLabServer.url.absoluteString, "--api-key", GridLabServer.key,
      "--api-secret", GridLabServer.secret, "--legacy-auth",
      "perf", "load-test", "--room", room, "--identity-prefix", "friend", "--audio-publishers", "1",
    ]
    process.standardOutput = FileHandle.nullDevice
    process.standardError = FileHandle.nullDevice
    try process.run()
  }

  /// Vanishes without saying goodbye, like a phone that lost its network.
  func crash() {
    guard process.isRunning else { return }
    Darwin.kill(process.processIdentifier, SIGKILL)
    process.waitUntilExit()
  }

  func leave() {
    guard process.isRunning else { return }
    process.interrupt()
    process.waitUntilExit()
  }

  deinit { crash() }
}

/// Another person in the room who only listens, to prove that our voice really arrives.
final class GridLabListener: NSObject, RoomDelegate, AudioRenderer, @unchecked Sendable {
  let room = Room()
  private let lock = NSLock()
  private var peak: Float = 0

  func join(_ target: InlineRTCSessionID, identity: String = "listener") async throws {
    room.add(delegate: self)
    try await room.connect(
      url: GridLabServer.url.absoluteString,
      token: GridLabServer.token(room: target.rawValue, identity: identity)
    )
  }

  func takePeak() -> Float {
    lock.withLock {
      defer { peak = 0 }
      return peak
    }
  }

  func room(_: Room, participant _: RemoteParticipant, didSubscribeTrack publication: RemoteTrackPublication) {
    (publication.track as? RemoteAudioTrack)?.add(audioRenderer: self)
  }

  func render(pcmBuffer: AVAudioPCMBuffer) {
    var loudest: Float = 0
    let frames = Int(pcmBuffer.frameLength)
    if let samples = pcmBuffer.int16ChannelData {
      for index in 0 ..< frames { loudest = max(loudest, abs(Float(samples[0][index])) / Float(Int16.max)) }
    } else if let samples = pcmBuffer.floatChannelData {
      for index in 0 ..< frames { loudest = max(loudest, abs(samples[0][index])) }
    }
    lock.withLock { peak = max(peak, loudest) }
  }
}

enum GridLabError: Error, CustomStringConvertible {
  case timedOut(String)

  var description: String {
    switch self {
    case let .timedOut(what): "Timed out waiting for \(what)"
    }
  }
}

/// Every state the session published, to catch a drop that has already healed.
actor GridLabTimeline {
  private(set) var latest: InlineRTCState?
  private var states: [InlineRTCConnectionState] = []

  init(_ session: InlineRTCSession) {
    Task { await self.follow(session) }
  }

  private func follow(_ session: InlineRTCSession) async {
    await session.start()
    let stream = await session.subscribe()
    for await state in stream {
      if latest?.rtc.state != state.rtc.state { states.append(state.rtc.state) }
      latest = state
    }
  }

  func mark() { states.removeAll() }
  func history() -> [InlineRTCConnectionState] { states }
}
#endif
