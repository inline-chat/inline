import Auth

/// The account/session authority that owns one realtime connection lifecycle.
///
/// Temporary V3 authorizations are transport-owned, replaceable application keys. Refreshing one
/// must not tear down the connection that just created it. Bearer tokens and permanent V3 account
/// session credentials remain authority changes and therefore require a new connection lifecycle.
enum RealtimeAuthAuthority: Equatable {
  case unavailable
  case bearer(userId: Int64, token: String)
  case inlineProtocol(userId: Int64, accountSessionId: Int64?, permanentKey: [UInt8]?)

  init(snapshot: AuthSnapshot) {
    switch snapshot.status {
    case .authenticated(let credentials):
      self = .bearer(userId: credentials.userId, token: credentials.token)
    case .authenticatedV3(let userId):
      self = .inlineProtocol(
        userId: userId,
        accountSessionId: snapshot.inlineProtocol?.accountSessionId,
        permanentKey: snapshot.inlineProtocol?.permanent.key
      )
    case .hydrating, .unauthenticated, .locked, .reauthRequired, .loggingOut:
      self = .unavailable
    }
  }
}

struct RealtimeAuthTransition: Equatable {
  let authorityChanged: Bool
  let credentialsChanged: Bool
  let temporaryRefreshed: Bool
  let temporaryPresenceChanged: Bool

  var requiresReconnect: Bool { authorityChanged || temporaryPresenceChanged }

  init(from previous: AuthSnapshot, to next: AuthSnapshot) {
    let previousAuthority = RealtimeAuthAuthority(snapshot: previous)
    let nextAuthority = RealtimeAuthAuthority(snapshot: next)
    authorityChanged = previousAuthority != nextAuthority
    credentialsChanged = previous.token != next.token || previous.inlineProtocol != next.inlineProtocol

    let sameV3Authority: Bool = switch (previousAuthority, nextAuthority) {
    case (.inlineProtocol, .inlineProtocol) where !authorityChanged: true
    default: false
    }
    let previousTemporary = previous.inlineProtocol?.temporary
    let nextTemporary = next.inlineProtocol?.temporary
    temporaryRefreshed = sameV3Authority && previousTemporary != nil && nextTemporary != nil &&
      previousTemporary != nextTemporary
    temporaryPresenceChanged = sameV3Authority &&
      ((previousTemporary == nil) != (nextTemporary == nil))
  }
}
