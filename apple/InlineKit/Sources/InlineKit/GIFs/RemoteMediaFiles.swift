import CryptoKit
import Foundation

/// Files of remote videos on this device. Each is fetched from the site that has it, which learns this
/// device's address, so callers ask only for what the user chose to load.
public enum RemoteMediaFiles {
  public enum Failure: Error, Equatable, Sendable {
    /// Not an HTTPS address.
    case address
    case status(Int)
    /// Larger than a GIF or short video should be, or not a picture or video at all.
    case content
  }

  /// The most kept; the ones not shown for longest go first.
  static let maximumBytes = 100_000_000
  static let maximumFileBytes = 10_000_000
  /// How long a site lets a device keep a file: a day, by KLIPY's headers. Then it is fetched again when it is
  /// shown, so one the site took down goes away here too.
  static let maximumAge: TimeInterval = 24 * 60 * 60

  private static let loader = Loader(session: .remoteMedia) { try folder() }

  /// The file at an address, when it is here.
  public static func cached(_ address: String) -> URL? {
    (try? folder()).flatMap { kept($0.appendingPathComponent(name(address))) }
  }

  private static func kept(_ file: URL) -> URL? { isExpired(file) ? nil : file.usedCacheFile }

  /// By when it was fetched. Showing a file changes only its modification date.
  static func isExpired(_ file: URL) -> Bool {
    guard let fetched = (try? FileManager.default.attributesOfItem(atPath: file.path))?[.creationDate] as? Date
    else { return false }
    return abs(fetched.timeIntervalSinceNow) >= maximumAge
  }

  /// The file at an address, fetched first when it isn't here.
  public static func file(_ address: String) async throws -> URL { try await loader.file(address) }

  static func name(_ address: String) -> String {
    let digest = SHA256.hash(data: Data(address.utf8)).prefix(16).map { String(format: "%02x", $0) }.joined()
    // Players and image readers go by it.
    let kind = (URL(string: address)?.pathExtension.lowercased()).flatMap { ["mp4", "jpg", "png"].contains($0) ? $0 : nil }
    return kind.map { "\(digest).\($0)" } ?? digest
  }

  static func folder() throws -> URL { try .cache("RemoteMedia") }

  static func removeAll() {
    if let folder = try? folder() { try? FileManager.default.removeItem(at: folder) }
  }

  @concurrent
  static func trim() async {
    if let folder = try? folder() { trim(folder) }
  }

  static func trim(_ folder: URL) {
    let files = (try? FileManager.default.contentsOfDirectory(at: folder, includingPropertiesForKeys: nil)) ?? []
    for file in files where isExpired(file) { try? FileManager.default.removeItem(at: file) }
    StickerFiles.trim(folder, to: maximumBytes)
  }

  /// Fetches each address once, however many views ask, and stops when none of them wants it anymore.
  actor Loader {
    private struct Fetch {
      let id = UUID()
      let task: Task<URL, any Error>
      var waiting = 1
    }

    private let session: URLSession
    private let folder: @Sendable () throws -> URL
    private var fetches: [String: Fetch] = [:]

    init(session: URLSession, folder: @escaping @Sendable () throws -> URL) {
      self.session = session
      self.folder = folder
    }

    func file(_ address: String) async throws -> URL {
      let file = try folder().appendingPathComponent(RemoteMediaFiles.name(address))
      if let file = RemoteMediaFiles.kept(file) { return file }
      guard let url = URL(string: address), url.scheme == "https", url.host() != nil else { throw Failure.address }

      let fetch: Fetch
      if let running = fetches[address] {
        fetch = running
        fetches[address]?.waiting += 1
      } else {
        fetch = Fetch(task: Task { [session] in try await Self.fetch(url, to: file, session: session) })
        fetches[address] = fetch
      }
      let result = await withTaskCancellationHandler {
        await fetch.task.result
      } onCancel: {
        Task { await self.leave(address, fetch.id) }
      }
      if fetches[address]?.id == fetch.id { fetches[address] = nil }
      return try result.get()
    }

    private func leave(_ address: String, _ id: UUID) {
      guard let fetch = fetches[address], fetch.id == id else { return }
      if fetch.waiting > 1 {
        fetches[address]?.waiting -= 1
      } else {
        fetches[address] = nil
        fetch.task.cancel()
      }
    }

    @concurrent
    private static func fetch(_ url: URL, to file: URL, session: URLSession) async throws -> URL {
      let (bytes, response) = try await session.bytes(from: url, delegate: SameHostRedirects())
      guard let response = response as? HTTPURLResponse else { throw Failure.content }
      guard response.statusCode == 200 else { throw Failure.status(response.statusCode) }
      let kind = response.mimeType?.lowercased() ?? ""
      guard kind.hasPrefix("video/") || kind.hasPrefix("image/"), response.expectedContentLength <= Int64(maximumFileBytes)
      else { throw Failure.content }
      var data = Data()
      data.reserveCapacity(max(0, Int(response.expectedContentLength)))
      for try await byte in bytes {
        data.append(byte)
        guard data.count <= maximumFileBytes else { throw Failure.content }
      }
      guard !data.isEmpty, response.expectedContentLength < 0 || data.count == Int(response.expectedContentLength)
      else { throw Failure.content }
      try data.write(to: file, options: .atomic)
      // Writing over an older copy can keep that one's date.
      try FileManager.default.setAttributes([.creationDate: Date()], ofItemAtPath: file.path)
      return file
    }
  }

  /// A site may move a file, but not send this device to another one.
  private final class SameHostRedirects: NSObject, URLSessionTaskDelegate {
    func urlSession(
      _: URLSession, task: URLSessionTask, willPerformHTTPRedirection _: HTTPURLResponse, newRequest request: URLRequest
    ) async -> URLRequest? {
      request.url?.scheme == "https" && request.url?.host() == task.originalRequest?.url?.host() ? request : nil
    }
  }
}

extension URLSession {
  /// For other sites: keeps no cookies and nothing on disk, and names the app without its version or the device's.
  static let remoteMedia: URLSession = {
    let configuration = URLSessionConfiguration.ephemeral
    configuration.httpCookieStorage = nil
    configuration.httpShouldSetCookies = false
    configuration.urlCredentialStorage = nil
    configuration.urlCache = nil
    configuration.timeoutIntervalForRequest = 20
    configuration.httpAdditionalHeaders = ["User-Agent": "Inline"]
    #if DEBUG
    if GifDebugFixture.isRequested, GifDebugFixture.klipyKey == nil { configuration.protocolClasses = [GifDebugFixture.KlipyStandIn.self] }
    #endif
    return URLSession(configuration: configuration)
  }()
}

extension URL {
  /// The file, when it is here. It counts as used now, so trimming takes the ones not shown for longest.
  public var usedCacheFile: URL? {
    guard FileManager.default.fileExists(atPath: path) else { return nil }
    try? FileManager.default.setAttributes([.modificationDate: Date()], ofItemAtPath: path)
    return self
  }

  /// A folder of this app's own: the Mac app has no sandbox, so other apps share the caches folder it is in.
  static func cache(_ name: String) throws -> URL {
    let folder = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask)[0]
      .appendingPathComponent(Bundle.main.bundleIdentifier ?? "chat.inline", isDirectory: true)
      .appendingPathComponent(name, isDirectory: true)
    try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
    return folder
  }
}
