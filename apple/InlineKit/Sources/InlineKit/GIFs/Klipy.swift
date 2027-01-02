import Foundation
import InlineProtocol

/// A GIF on KLIPY, as its search gives it.
public struct KlipyGif: Hashable, Sendable, Identifiable {
  public let id: Int64
  /// KLIPY's name for it in requests and links.
  public let slug: String
  /// The small one the picker plays.
  public let preview: String
  /// What is sent.
  public let video: RemoteVideo
}

/// Whether this device may load GIFs from KLIPY, which sees its IP address. On until the user turns it off,
/// where GIFs are on. Elsewhere it is off, and a GIF from KLIPY asks first.
public enum KlipyPreferences {
  public static let provider = "klipy"
  public static let isOnKey = "gifs.loadsFromKlipy"
  /// Posted when the user turns it on or off.
  public static let didChange = Notification.Name("KlipyPreferencesDidChange")

  public static func isOn(userDefaults: UserDefaults = .standard) -> Bool {
    userDefaults.object(forKey: isOnKey) == nil
      ? ExperimentalFeatureFlags.gifsEnabled(in: userDefaults) : userDefaults.bool(forKey: isOnKey)
  }

  /// Whether settings offer it: where GIFs are on, and to someone who has chosen, so they can change their mind.
  public static func isOffered(userDefaults: UserDefaults = .standard) -> Bool {
    ExperimentalFeatureFlags.gifsEnabled(in: userDefaults) || userDefaults.object(forKey: isOnKey) != nil
  }

  public static func setOn(_ isOn: Bool, userDefaults: UserDefaults = .standard) {
    guard isOn != Self.isOn(userDefaults: userDefaults) else { return }
    userDefaults.set(isOn, forKey: isOnKey)
    NotificationCenter.default.post(name: didChange, object: nil)
  }
}

/// KLIPY's API (docs.klipy.com). This device calls it itself, and tells it nothing about the user.
/// The key is part of every address, so addresses and the errors that carry them stay out of logs.
public struct Klipy: Sendable {
  public enum Failure: Error, Equatable, Sendable {
    case offline
    /// Asked too often.
    case busy
    case unavailable
  }

  public struct Page: Sendable {
    public var gifs: [KlipyGif]
    public var hasMore: Bool
  }

  public enum ReportReason: String, CaseIterable, Sendable {
    case nudity, violence, hateSpeech = "hate_speech", harassment, copyright, illegal, other
  }

  private let key: String
  private let session: URLSession

  public init(key: String) { self.init(key: key, session: .remoteMedia) }

  init(key: String, session: URLSession) {
    self.key = key
    self.session = session
  }

  /// Whether an address is one of KLIPY's, its files included.
  static func isAddress(_ address: String?) -> Bool {
    guard let host = address.flatMap({ URL(string: $0) })?.host()?.lowercased() else { return false }
    return host == "klipy.com" || host.hasSuffix(".klipy.com")
  }

  /// GIFs for a search, best first, or what is popular now for an empty one. Pages start at 1.
  public func gifs(_ query: String, page: Int) async throws(Failure) -> Page {
    var parameters = [
      "page": "\(page)", "per_page": "24", "content_filter": "high", "format_filter": "mp4,jpg",
    ]
    if !query.isEmpty { parameters["q"] = query }
    let data = try await send(query.isEmpty ? "trending" : "search", parameters)
    guard let response = try? JSONDecoder().decode(Response.self, from: data), response.result else { throw .unavailable }
    var seen = Set<Int64>()
    return Page(
      gifs: response.data.data.compactMap { $0.value?.gif }.filter { seen.insert($0.id).inserted },
      hasMore: response.data.has_next ?? false
    )
  }

  /// Tells KLIPY which GIF a search led to, which is how it ranks them.
  public func noteSent(_ slug: String, query: String) async {
    _ = try? await send("share/\(slug)", body: ["q": query])
  }

  public func report(_ slug: String, _ reason: ReportReason) async throws(Failure) {
    _ = try await send("report/\(slug)", body: ["reason": reason.rawValue])
  }

  private func send(
    _ path: String, _ parameters: [String: String] = [:], body: [String: String]? = nil
  ) async throws(Failure) -> Data {
    var components = URLComponents()
    components.scheme = "https"
    components.host = "api.klipy.com"
    components.path = "/api/v1/\(key)/gifs/\(path)"
    if !parameters.isEmpty {
      components.queryItems = parameters.sorted { $0.key < $1.key }.map { URLQueryItem(name: $0.key, value: $0.value) }
    }
    guard let url = components.url else { throw .unavailable }
    var request = URLRequest(url: url)
    if let body {
      request.httpMethod = "POST"
      request.httpBody = try? JSONEncoder().encode(body)
      request.setValue("application/json", forHTTPHeaderField: "Content-Type")
    }
    let answer: (Data, URLResponse)
    do { answer = try await session.data(for: request) } catch { throw .offline }
    switch (answer.1 as? HTTPURLResponse)?.statusCode ?? 0 {
    case 200 ..< 300: return answer.0
    case 429: throw .busy
    default: throw .unavailable
    }
  }

  // MARK: What it answers

  private struct Response: Decodable {
    let result: Bool
    let data: Items

    struct Items: Decodable {
      let data: [Lenient<Item>]
      let has_next: Bool?
    }
  }

  /// Ads come in the same list and look different; one that can't be read costs only itself.
  private struct Lenient<Value: Decodable>: Decodable {
    let value: Value?
    init(from decoder: Decoder) throws { value = try? Value(from: decoder) }
  }

  private struct Item: Decodable {
    struct File: Decodable {
      let url: String
      let width: Int32
      let height: Int32
    }

    let id: Int64
    let slug: String
    let title: String?
    let type: String?
    /// By size (`hd`, `md`, `sm`, `xs`), then by format.
    let file: [String: Lenient<[String: Lenient<File>]>]

    private func first(_ format: String, _ sizes: [String]) -> File? {
      sizes.lazy.compactMap { file[$0]?.value?[format]?.value }.first { $0.width > 0 && $0.height > 0 }
    }

    var gif: KlipyGif? {
      guard type == nil || type == "gif", !slug.isEmpty,
            let sent = first("mp4", ["md", "sm", "hd", "xs"]), let preview = first("mp4", ["sm", "xs", "md", "hd"])
      else { return nil }
      return KlipyGif(id: id, slug: slug, preview: preview.url, video: .with {
        $0.url = sent.url
        $0.w = sent.width
        $0.h = sent.height
        $0.isAnimated = true
        $0.provider = KlipyPreferences.provider
        $0.providerID = slug
        $0.pageURL = "https://klipy.com/gifs/\(slug)"
        if let title, !title.isEmpty { $0.title = title }
        // The one the picker has loaded, so the sent message has it from its first frame.
        if let still = first("jpg", ["sm", "xs", "md", "hd"]) { $0.stillURL = still.url }
      })
    }
  }
}
