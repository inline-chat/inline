import Foundation

/// ChatGPT's answer to an offer.
public struct DotVoiceAnswer: Sendable, Equatable {
  /// Realtime call id (`rtc_…`), or an opaque id the relay keeps.
  public var callID: String
  public var sdp: String
  /// Whether the caller must attach the call to the Dot.
  public var needsAttach: Bool

  public init(callID: String, sdp: String, needsAttach: Bool) {
    self.callID = callID
    self.sdp = sdp
    self.needsAttach = needsAttach
  }
}

/// Carries call setup to whoever holds the ChatGPT token (the bridge), so
/// the app never sees it. Media goes straight from the app to OpenAI.
public protocol DotVoiceSignaler: Sendable {
  func startCall(offerSDP: String) async throws -> DotVoiceAnswer
  func attach(callID: String) async throws
  /// Ends the call. `connectedMs` is how long it was live, when it was.
  func stop(callID: String, connectedMs: Int?) async throws
}

public struct DotVoiceSignalingError: Error, Sendable, Equatable, CustomStringConvertible {
  public var status: Int?
  public var detail: String

  public init(status: Int?, detail: String) {
    self.status = status
    self.detail = detail
  }

  public var description: String {
    status.map { "\($0): \(detail)" } ?? detail
  }
}

/// Development signaler for the 2026-12-04 call lab server (`run_call.py`),
/// which holds the token and proxies create, attach and stop for one call.
/// Not for release builds: the lab binds to localhost on the developer's Mac.
public struct DotVoiceLabSignaler: DotVoiceSignaler {
  public var baseURL: URL
  private let session: URLSession

  public init(baseURL: URL, session: URLSession = .shared) {
    self.baseURL = baseURL
    self.session = session
  }

  public func startCall(offerSDP: String) async throws -> DotVoiceAnswer {
    let (data, _) = try await post("call", body: Data(offerSDP.utf8), contentType: "application/sdp")
    guard let sdp = String(data: data, encoding: .utf8), sdp.hasPrefix("v=0") else {
      throw DotVoiceSignalingError(status: nil, detail: "answer is not SDP") // l10n-ignore: diagnostics
    }
    // The lab keeps the call id itself.
    return DotVoiceAnswer(callID: "lab", sdp: sdp, needsAttach: true)
  }

  public func attach(callID _: String) async throws {
    _ = try await post("attach", body: Data("{}".utf8), contentType: "application/json")
  }

  public func stop(callID _: String, connectedMs: Int?) async throws {
    let body = try JSONSerialization.data(withJSONObject: ["client_duration_ms": connectedMs ?? 0])
    _ = try await post("stop", body: body, contentType: "application/json")
  }

  private func post(_ path: String, body: Data, contentType: String) async throws -> (Data, HTTPURLResponse) {
    var request = URLRequest(url: baseURL.appending(path: path))
    request.httpMethod = "POST"
    request.httpBody = body
    request.setValue(contentType, forHTTPHeaderField: "Content-Type")
    request.timeoutInterval = 30
    let (data, response) = try await session.data(for: request)
    guard let http = response as? HTTPURLResponse else {
      throw DotVoiceSignalingError(status: nil, detail: "no HTTP response") // l10n-ignore: diagnostics
    }
    guard (200 ..< 300).contains(http.statusCode) else {
      let detail = String(decoding: data.prefix(300), as: UTF8.self)
      throw DotVoiceSignalingError(status: http.statusCode, detail: detail)
    }
    return (data, http)
  }
}
