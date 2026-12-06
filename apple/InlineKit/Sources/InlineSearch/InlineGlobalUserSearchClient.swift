import InlineKit

public protocol InlineGlobalUserSearching: Sendable {
  func searchUsers(query: String) async throws -> [ApiUser]
}

public struct InlineApiGlobalUserSearchClient: InlineGlobalUserSearching {
  // The ApiClient parameter is unused; it is kept for source compatibility.
  public init(api _: ApiClient = .shared) {}

  public func searchUsers(query: String) async throws -> [ApiUser] {
    // Realtime RPC, so V3-native sessions need no bearer credential.
    try await InlineRPCClient.shared.searchContacts(query: query).users
  }
}
