import Foundation
import Testing
@testable import InlineIntents

@Suite("Bounded notification avatar download")
struct InlineNotificationAvatarTests {
  @Test func onlyConfirmedAbsenceOfPhotoAllowsInitials() {
    #expect(InlineNotificationAvatar.fallbackSource(hasProfilePhoto: false, hasPhotoURL: false) == .noPhotoConfigured)
    #expect(InlineNotificationAvatar.fallbackSource(hasProfilePhoto: nil, hasPhotoURL: false) == .configuredPhotoUnavailable)
    #expect(InlineNotificationAvatar.fallbackSource(hasProfilePhoto: true, hasPhotoURL: false) == .configuredPhotoUnavailable)
    #expect(InlineNotificationAvatar.fallbackSource(hasProfilePhoto: false, hasPhotoURL: true) == .configuredPhotoUnavailable)
  }

  @Test(.timeLimit(.minutes(1)), arguments: ["valid", "exact-limit", "oversize-header", "oversize-stream", "misleading-length", "not-found", "insecure"])
  func boundsResponseBeforeImageDecoding(scenario: String) async {
    let configuration = URLSessionConfiguration.ephemeral
    configuration.protocolClasses = [AvatarProtocol.self]
    let session = URLSession(configuration: configuration)
    defer { session.invalidateAndCancel() }
    let scheme = scenario == "insecure" ? "http" : "https"
    let url = URL(string: "\(scheme)://notification.invalid/\(scenario)")!
    let data = await InlineNotificationAvatar.data(from: url, session: session)
    switch scenario {
    case "valid": #expect(data == Data([1, 2, 3]))
    case "exact-limit": #expect(data?.count == InlineNotificationAvatar.maximumBytes)
    default: #expect(data == nil)
    }
    if ["oversize-header", "oversize-stream", "misleading-length"].contains(scenario) {
      await expectStopped(url)
    }
  }

  @Test(.timeLimit(.minutes(1))) func cancellationWhileWaitingForHeadersStopsTheRequest() async {
    let configuration = URLSessionConfiguration.ephemeral
    configuration.protocolClasses = [AvatarProtocol.self]
    let session = URLSession(configuration: configuration)
    defer { session.invalidateAndCancel() }
    let url = URL(string: "https://notification.invalid/delayed-headers")!
    let task = Task { await InlineNotificationAvatar.data(from: url, session: session) }
    for _ in 0..<100 {
      if AvatarProtocol.events.contains("started", url: url) { break }
      try? await Task.sleep(for: .milliseconds(10))
    }
    #expect(AvatarProtocol.events.contains("started", url: url))
    task.cancel()
    #expect(await task.value == nil)
    await expectStopped(url)
  }

  @Test func usesTheExportedPhotoOnlyWhenItIsTheOneNamed() throws {
    let directory = FileManager.default.temporaryDirectory.appendingPathComponent("avatars-\(UUID().uuidString)")
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: directory) }
    // The app writes "INPab_cd-..." with "-" for "_".
    for name in ["user-7-v2-INPab-cdefghijklmnopqrstu.jpg", "user-7-fallback-Sam.png", "user-70-v2-INPzzzzzzzzzzzzzzzzzzzzz.jpg"] {
      try Data([1]).write(to: directory.appendingPathComponent(name))
    }
    func exported(_ user: String, _ url: String) throws -> InlineNotificationAvatar.Exported? {
      try InlineNotificationAvatar.exported(userID: user, photoURL: #require(URL(string: url)), in: directory)
    }

    let direct = try exported("7", "https://cdn.invalid/files/INPab_cdefghijklmnopqrstu/x.jpg?X-Amz-Signature=1")
    #expect(direct?.isCurrent == true)
    #expect(direct?.url.lastPathComponent == "user-7-v2-INPab-cdefghijklmnopqrstu.jpg")
    #expect(try exported("7", "https://api.invalid/file?id=INPab_cdefghijklmnopqrstu&exp=1&sig=2")?.isCurrent == true)
    // Changed since the export: only good enough when the download fails.
    #expect(try exported("7", "https://cdn.invalid/files/INPnewnewnewnewnewnewnew/x.jpg")?.isCurrent == false)
    // Drawn initials and other people's photos never stand in.
    #expect(try exported("8", "https://cdn.invalid/files/INPab_cdefghijklmnopqrstu/x.jpg") == nil)
  }

  private func expectStopped(_ url: URL) async {
    for _ in 0..<100 {
      if AvatarProtocol.events.contains("stopped", url: url) { break }
      try? await Task.sleep(for: .milliseconds(10))
    }
    #expect(AvatarProtocol.events.contains("stopped", url: url))
  }
}

private final class AvatarProtocol: URLProtocol, @unchecked Sendable {
  static let events = ProtocolEvents()
  override class func canInit(with request: URLRequest) -> Bool { true }
  override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

  override func startLoading() {
    Self.events.record("started", url: request.url!)
    let path = request.url!.lastPathComponent
    if path == "delayed-headers" { return }
    let maximum = InlineNotificationAvatar.maximumBytes
    let headers: [String: String] = switch path {
    case "oversize-header": ["Content-Length": String(maximum + 1)]
    case "misleading-length": ["Content-Length": String(maximum)]
    default: [:]
    }
    let response = HTTPURLResponse(
      url: request.url!, statusCode: path == "not-found" ? 404 : 200,
      httpVersion: "HTTP/1.1", headerFields: headers
    )!
    client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
    if path == "oversize-header" {
      // Never complete: rejecting the headers must return without waiting for a body.
      return
    }
    if ["oversize-stream", "exact-limit", "misleading-length"].contains(path) {
      for _ in 0..<32 { client?.urlProtocol(self, didLoad: Data(repeating: 1, count: maximum / 32)) }
      if path != "exact-limit" {
        client?.urlProtocol(self, didLoad: Data([1]))
        // Never complete: the reader must stop as soon as it crosses the byte budget.
        return
      }
    } else {
      client?.urlProtocol(self, didLoad: Data([1, 2, 3]))
    }
    client?.urlProtocolDidFinishLoading(self)
  }

  override func stopLoading() { Self.events.record("stopped", url: request.url!) }
}

private final class ProtocolEvents: @unchecked Sendable {
  private let lock = NSLock()
  private var events: Set<String> = []
  func record(_ event: String, url: URL) { lock.withLock { _ = events.insert(event + url.absoluteString) } }
  func contains(_ event: String, url: URL) -> Bool { lock.withLock { events.contains(event + url.absoluteString) } }
}
