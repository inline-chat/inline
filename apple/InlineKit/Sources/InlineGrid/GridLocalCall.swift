import InlineProtocol

/// The one call state every Grid surface renders, on Mac and iPhone, so they
/// never disagree mid-transition. You are in a room from the tap: joining,
/// making a room and bringing the call here all look the same.
public enum GridLocalCall: Equatable {
  /// Browsing, or a leave is settling.
  case none
  /// On the way into a room; `roomID` is nil while a new room is made.
  case joining(spaceID: Int64, roomID: Int64?)
  case active(spaceID: Int64, roomID: Int64, link: GridCallLink)
  /// Listed for this session without media here, e.g. after a relaunch.
  case paused(GridCurrentCall)
  /// Carried by another device.
  case elsewhere(GridCurrentCall)

  @MainActor
  public init(store: GridRoomService) {
    switch store.pendingMembership {
      case .leave:
        self = .none
        return
      case let .create(spaceID):
        self = .joining(spaceID: spaceID, roomID: nil)
        return
      case let .join(spaceID, roomID), let .move(spaceID, roomID):
        self = .joining(spaceID: spaceID, roomID: roomID)
        return
      case nil:
        break
    }
    guard let call = store.knownCall else {
      self = .none
      return
    }
    if call.ownedByCurrentSession {
      self = store.hasLocalAdmission
        ? .active(spaceID: call.spaceID, roomID: call.roomID, link: GridCallLink(store: store, call: call))
        : .paused(call)
    } else {
      self = store.callTransferEnabled ? .elsewhere(call) : .none
    }
  }

  /// The space of the room you are in or on the way into. Your microphone and
  /// Leave work there from the tap, not after the server answers.
  public var localSpaceID: Int64? {
    switch self {
      case let .joining(spaceID, _), let .active(spaceID, _, _): spaceID
      case .none, .paused, .elsewhere: nil
    }
  }

  /// The room you are in or on the way into.
  public var localRoomID: Int64? {
    switch self {
      case let .joining(_, roomID): roomID
      case let .active(_, roomID, _): roomID
      case .none, .paused, .elsewhere: nil
    }
  }

  /// The call to bring here: paused on this device or carried by another.
  public var callToBringHere: GridCurrentCall? {
    switch self {
      case let .paused(call), let .elsewhere(call): call
      case .none, .joining, .active: nil
    }
  }

  /// You can't hear the room yet. Shown as a small pulsing dot on the other
  /// people in it, never on you and never as text.
  public var isPending: Bool {
    switch self {
      case .joining: true
      case let .active(_, _, link): link.isPending
      case .none, .paused, .elsewhere: false
    }
  }
}

/// The local call's media link. Being alone in a room has no media session
/// by design, so that is not a pending state.
public enum GridCallLink: Equatable {
  case live
  case alone
  case connecting
  case reconnecting
  /// Nothing will retry; the controls say why and offer an action.
  case failed

  @MainActor
  init(store: GridRoomService, call: GridCurrentCall) {
    // Read alone from the room, not the transport: tearing down media after
    // the last person leaves must not read as connecting.
    let room = store.grid(spaceID: call.spaceID)?.rooms.first { $0.id == call.roomID }
    if let room, room.avatars.count <= 1 {
      self = .alone
      return
    }
    switch store.media.connectionState {
      case .connected: self = .live
      // Someone is here and media has not started yet.
      case .disconnected: self = .connecting
      case .connecting: self = store.media.isReconnecting ? .reconnecting : .connecting
      case .failed: self = .failed
    }
  }

  public var isPending: Bool {
    self == .connecting || self == .reconnecting
  }
}

public extension GridRoomService {
  /// What tapping a room does. The room that holds your call brings it here;
  /// any other, or one you just left, is joined.
  func enter(roomID: Int64) {
    if callTransferEnabled, GridLocalCall(store: self).callToBringHere?.roomID == roomID {
      moveCallHere()
    } else {
      join(roomID: roomID)
    }
  }
}

extension GridRoomService {
  /// The call this session is in or could bring here.
  var knownCall: GridCurrentCall? {
    #if os(macOS)
    // Without call transfer only the room says you are in it: the reported
    // call is not updated by Leave. Grid on iPhone needs call transfer.
    guard callTransferEnabled else {
      return currentSessionRoom.map { room in
        GridCurrentCall.with {
          $0.spaceID = room.spaceID
          $0.roomID = room.id
          $0.ownedByCurrentSession = true
        }
      }
    }
    #endif
    return currentCall
  }
}
