import Auth
import InlineProtocol

/// Calls for what is not a transaction.
extension RealtimeV2 {
  public func revokeSession(_ sessionID: Int64) async throws -> InlineProtocol.RevokeSessionResult {
    let result = try await callRpcDirect(
      method: .revokeSession,
      input: .revokeSession(.with {
        $0.sessionID = sessionID
      })
    )

    guard case let .revokeSession(revokeResult)? = result else {
      throw RealtimeDirectRpcError.rpcError(errorCode: .internalError, message: nil, code: 500)
    }

    return revokeResult
  }

  public func getSessions() async throws -> InlineProtocol.GetSessionsResult {
    let result = try await callRpcDirect(
      method: .getSessions,
      input: .getSessions(.with { _ in })
    )

    guard case let .getSessions(sessionsResult)? = result else {
      throw RealtimeDirectRpcError.rpcError(errorCode: .internalError, message: nil, code: 500)
    }

    return sessionsResult
  }

  public func createCliSession(
    deviceID: String,
    deviceName: String?,
    clientVersion: String,
    osVersion: String?
  ) async throws -> InlineProtocol.CreateCliSessionResult {
    let result = try await callRpcDirect(
      method: .createCliSession,
      input: .createCliSession(.with {
        $0.deviceID = deviceID
        if let deviceName {
          $0.deviceName = deviceName
        }
        $0.clientVersion = clientVersion
        if let osVersion {
          $0.osVersion = osVersion
        }
      })
    )

    guard case let .createCliSession(createResult)? = result else {
      throw RealtimeDirectRpcError.rpcError(errorCode: .internalError, message: nil, code: 500)
    }

    return createResult
  }

  public func checkUsername(_ username: String) async throws -> InlineProtocol.CheckUsernameResult {
    let result = try await callRpcDirect(
      method: .checkUsername,
      input: .checkUsername(.with {
        $0.username = username
      })
    )

    guard case let .checkUsername(usernameResult)? = result else {
      throw RealtimeDirectRpcError.rpcError(errorCode: .internalError, message: nil, code: 500)
    }

    return usernameResult
  }

  public func changeUsername(_ username: String) async throws -> InlineProtocol.ChangeUsernameResult {
    let result = try await callRpcDirect(
      method: .changeUsername,
      input: .changeUsername(.with {
        $0.username = username
      })
    )

    guard case let .changeUsername(usernameResult)? = result else {
      throw RealtimeDirectRpcError.rpcError(errorCode: .internalError, message: nil, code: 500)
    }

    return usernameResult
  }

  public func updateProfile(
    firstName: String?,
    lastName: String?,
    bio: String?
  ) async throws -> InlineProtocol.UpdateProfileResult {
    let result = try await callRpcDirect(
      method: .updateProfile,
      input: .updateProfile(.with {
        if let firstName {
          $0.firstName = firstName
        }
        if let lastName {
          $0.lastName = lastName
        }
        if let bio {
          $0.bio = bio
        }
      })
    )

    guard case let .updateProfile(profileResult)? = result else {
      throw RealtimeDirectRpcError.rpcError(errorCode: .internalError, message: nil, code: 500)
    }

    return profileResult
  }

  public func setProfilePhoto(fileUniqueID: String?) async throws -> InlineProtocol.SetProfilePhotoResult {
    let result = try await callRpcDirect(
      method: .setProfilePhoto,
      input: .setProfilePhoto(.with {
        $0.fileUniqueID = fileUniqueID ?? ""
      })
    )

    guard case let .setProfilePhoto(profileResult)? = result else {
      throw RealtimeDirectRpcError.rpcError(errorCode: .internalError, message: nil, code: 500)
    }

    return profileResult
  }

  public func getExternalProfilePhoto(
    provider: InlineProtocol.ExternalProfileProvider,
    username: String
  ) async throws -> InlineProtocol.GetExternalProfilePhotoResult {
    let result = try await callRpcDirect(
      method: .getExternalProfilePhoto,
      input: .getExternalProfilePhoto(.with {
        $0.provider = provider
        $0.username = username
      })
    )

    guard case let .getExternalProfilePhoto(profilePhotoResult)? = result else {
      throw RealtimeDirectRpcError.rpcError(errorCode: .internalError, message: nil, code: 500)
    }

    return profilePhotoResult
  }

  public func collapseHistory(
    peer: InlineProtocol.InputPeer,
    maxID: Int64?
  ) async throws -> Int64? {
    let mutationToken = try auth.beginAccountMutation()
    let result = try await callRpcDirect(
      method: .collapseHistory,
      input: .collapseHistory(.with {
        $0.peerID = peer
        if let maxID {
          $0.maxID = maxID
        }
      })
    )

    guard case let .collapseHistory(collapseResult)? = result else {
      throw RealtimeDirectRpcError.rpcError(errorCode: .internalError, message: nil, code: 500)
    }
    guard let boundaryUpdate = collapseResult.updates.first(where: {
      if case .dialogCollapsedMaxID = $0.update {
        return true
      }
      return false
    }), case let .dialogCollapsedMaxID(boundary) = boundaryUpdate.update else {
      throw RealtimeDirectRpcError.rpcError(errorCode: .internalError, message: nil, code: 500)
    }

    try await applyUpdatesAndWait(collapseResult.updates, accountToken: mutationToken)
    return boundary.hasMaxID ? boundary.maxID : nil
  }
}
