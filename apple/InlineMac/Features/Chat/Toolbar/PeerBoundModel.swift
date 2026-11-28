import Combine
import Foundation
import InlineKit

// Holders for a toolbar view's per-chat model. The chat route is rebuilt per chat, so in practice the peer never
// changes under a view; the holders still give the model for the peer being rendered, and `PeerBoundBox` makes its
// model on first read (see below). They came from the stable chat route experiment (removed 2026-11-28); the
// toolbar is due to be replaced, so they stay until then.

/// Holds the current chat's `ObservableObject` model and forwards its changes to the view.
@MainActor
final class PeerBoundObject<Model: ObservableObject>: ObservableObject
  where Model.ObjectWillChangePublisher == ObservableObjectPublisher
{
  private(set) var peer: Peer
  private(set) var current: Model
  private let release: (Model) -> Void
  private var forwarding: AnyCancellable?

  init(peer: Peer, model: Model, release: @escaping (Model) -> Void = { _ in }) {
    self.peer = peer
    current = model
    self.release = release
    forwardChanges()
  }

  func model(for peer: Peer, make: (Peer) -> Model) -> Model {
    guard self.peer != peer else { return current }
    let outgoing = current
    self.peer = peer
    current = make(peer)
    forwardChanges()
    let release = release
    DispatchQueue.main.async {
      release(outgoing)
    }
    return current
  }

  private func forwardChanges() {
    forwarding = current.objectWillChange.sink { [weak self] _ in
      self?.objectWillChange.send()
    }
  }
}

/// Holds the current chat's `@Observable` model. Held in `@State`; it publishes nothing itself,
/// since the view reading it is already re-rendering for the new peer and then tracks the new
/// model's properties.
///
/// The model is made on first read, not in `init`: `State(initialValue:)` evaluates its argument on
/// every init of the owning view (every parent body pass), so an eagerly made model would be built
/// and thrown away on each pass, with whatever reads and observations it starts.
@MainActor
final class PeerBoundBox<Model: AnyObject> {
  private(set) var peer: Peer?
  private(set) var current: Model?
  private let release: (Model) -> Void

  init(release: @escaping (Model) -> Void = { _ in }) {
    self.release = release
  }

  func model(for peer: Peer, make: (Peer) -> Model) -> Model {
    if let current, self.peer == peer { return current }
    let outgoing = current
    let model = make(peer)
    self.peer = peer
    current = model
    if let outgoing {
      let release = release
      DispatchQueue.main.async {
        release(outgoing)
      }
    }
    return model
  }
}
