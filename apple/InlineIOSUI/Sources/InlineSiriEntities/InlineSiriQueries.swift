#if compiler(>=6.4)
import AppIntents
import Foundation

/// Answers Siri's queries over the app's connection. Only the app registers one: queries run in the
/// app (`.main`), never in the notification extension.
@available(iOS 27.0, macOS 27.0, *)
package protocol InlineSiriEntityLookup: Sendable {
  func people(identifiers: [String]) async throws -> [InlineSiriPersonEntity]
  func people(matching string: String) async throws -> [InlineSiriPersonEntity]
  func people(for input: [IntentPerson]) async throws -> [InlineSiriPersonEntity]
  func conversations(identifiers: [String]) async throws -> [InlineSiriConversationEntity]
  func conversations(matching string: String) async throws -> [InlineSiriConversationEntity]
  func messages(identifiers: [String]) async throws -> [InlineSiriMessageEntity]
}

package struct InlineSiriLookupNotReady: Error, CustomLocalizedStringResourceConvertible {
  package var localizedStringResource: LocalizedStringResource {
    "Inline is still starting. Open Inline, then try this action again."
  }
}

@available(iOS 27.0, macOS 27.0, *)
public struct InlineSiriPersonQuery: EntityStringQuery, IntentValueQuery {
  public static var allowedExecutionTargets: IntentExecutionTargets { .main }
  @Dependency(default: { () async throws -> any InlineSiriEntityLookup in throw InlineSiriLookupNotReady() })
  private var lookup: any InlineSiriEntityLookup
  public init() {}
  public func entities(for identifiers: [String]) async throws -> [InlineSiriPersonEntity] {
    try await lookup.people(identifiers: identifiers)
  }
  public func suggestedEntities() async throws -> [InlineSiriPersonEntity] { try await entities(matching: "") }
  public func entities(matching string: String) async throws -> [InlineSiriPersonEntity] {
    try await lookup.people(matching: string)
  }
  public func values(for input: [IntentPerson]) async throws -> [InlineSiriPersonEntity] {
    try await lookup.people(for: input)
  }
}

@available(iOS 27.0, macOS 27.0, *)
public struct InlineSiriConversationQuery: EntityStringQuery {
  public static var allowedExecutionTargets: IntentExecutionTargets { .main }
  @Dependency(default: { () async throws -> any InlineSiriEntityLookup in throw InlineSiriLookupNotReady() })
  private var lookup: any InlineSiriEntityLookup
  public init() {}
  public func entities(for identifiers: [String]) async throws -> [InlineSiriConversationEntity] {
    try await lookup.conversations(identifiers: identifiers)
  }
  public func suggestedEntities() async throws -> [InlineSiriConversationEntity] { try await entities(matching: "") }
  public func entities(matching string: String) async throws -> [InlineSiriConversationEntity] {
    try await lookup.conversations(matching: string)
  }
}

@available(iOS 27.0, macOS 27.0, *)
public struct InlineSiriMessageQuery: EntityQuery {
  public static var allowedExecutionTargets: IntentExecutionTargets { .main }
  @Dependency(default: { () async throws -> any InlineSiriEntityLookup in throw InlineSiriLookupNotReady() })
  private var lookup: any InlineSiriEntityLookup
  public init() {}
  public func entities(for identifiers: [String]) async throws -> [InlineSiriMessageEntity] {
    try await lookup.messages(identifiers: identifiers)
  }
}
#endif
