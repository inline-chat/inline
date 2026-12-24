import Foundation

/// The draft a composer held when editing a sent message took its place, given back when the edit is
/// sent or cancelled. The composer keeps its own copy, exactly as typed; the draft store keeps one too,
/// for an edit that outlives the composer (another chat opened, the app quit).
@MainActor
public final class DraftBeforeEdit {
  private let peer: Peer
  private let store: Drafts2
  private var typed: NSAttributedString?
  private var isEditing = false

  public init(peer: Peer, store: Drafts2 = .shared) {
    self.peer = peer
    self.store = store
  }

  /// An edit is about to replace what is typed. Going from one edit to another keeps the first draft.
  public func begin(typed: NSAttributedString, text: @autoclosure () -> Drafts2Text) {
    guard !isEditing else { return }
    isEditing = true
    self.typed = typed.length > 0 ? NSAttributedString(attributedString: typed) : nil
    let text = text()
    // Empty here but not in the draft: it was typed in another window, whose composer keeps it.
    if text.isEmpty, let draft = store.load(peer: peer), !Drafts2Text(text: draft.text).isEmpty { return }
    store.keepTextBeforeEdit(peer: peer, text)
  }

  /// The composer opened on an edit begun earlier: the store has its draft.
  public func resume() {
    isEditing = true
  }

  /// The edit is over. What the composer goes back to; nil when nothing was typed before it.
  public func end(render: (Drafts2Text) -> NSAttributedString) -> NSAttributedString? {
    guard isEditing else { return nil }
    isEditing = false
    let stored = store.takeTextBeforeEdit(peer: peer)
    defer { typed = nil }
    return typed ?? stored.map(render)
  }
}
