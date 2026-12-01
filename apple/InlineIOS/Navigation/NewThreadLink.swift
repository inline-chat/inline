import Combine
import Foundation
import InlineKit

/// `inline://new-thread?mention=<userId>`: opens the New Thread composer, with someone already
/// mentioned when the link names them. The New Thread widget and the Inbox widget's compose
/// button write these links. iOS only, so it stays out of the shared `InlineDeepLink` routes.
struct NewThreadLink: Equatable, Sendable {
  static let host = "new-thread"

  var mentionUserID: Int64?
  var spaceID: Int64?

  init(mentionUserID: Int64? = nil, spaceID: Int64? = nil) {
    self.mentionUserID = mentionUserID
    self.spaceID = spaceID
  }

  init?(url: URL) {
    guard InlineDeepLink.isSupportedScheme(url.scheme), url.host?.lowercased() == Self.host else { return nil }
    let items = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems ?? []
    func id(_ name: String) -> Int64? {
      items.first { $0.name.lowercased() == name }?.value.flatMap(Int64.init).flatMap { $0 > 0 ? $0 : nil }
    }
    mentionUserID = id("mention")
    spaceID = id("space")
  }

  func url(scheme: String = InlineDeepLink.configuredScheme) -> URL? {
    var components = URLComponents()
    components.scheme = scheme
    components.host = Self.host
    var items: [URLQueryItem] = []
    if let mentionUserID { items.append(URLQueryItem(name: "mention", value: String(mentionUserID))) }
    if let spaceID { items.append(URLQueryItem(name: "space", value: String(spaceID))) }
    components.queryItems = items.isEmpty ? nil : items
    return components.url
  }
}

/// Holds a New Thread link until the signed-in root view is there to open it, including on a
/// cold launch from a widget.
@MainActor
final class NewThreadLinkRouter: ObservableObject {
  static let shared = NewThreadLinkRouter()

  @Published var pending: NewThreadLink?
}
