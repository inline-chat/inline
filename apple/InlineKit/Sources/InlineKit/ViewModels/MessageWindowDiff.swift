import Foundation

/// How a reloaded message window differs from the one on screen.
///
/// A reload rereads the whole window, but most reloads (a history refetch on open, sync catch-up)
/// return the rows already shown. Lists use this to skip the update or touch only the rows that
/// changed instead of rebuilding every visible cell.
public enum MessageWindowDiff: Equatable, Sendable {
  /// Same messages, same order, same content.
  case unchanged
  /// Same messages in the same order; these (stable ids) have new content.
  case updated(Set<Int64>)
  /// Every shown message is still there, unchanged and in the same order; these were added.
  case inserted(Set<Int64>)
  /// The remaining messages are unchanged and in the same order; these are gone.
  case removed(Set<Int64>)
  /// Anything else: reorders, or additions or removals together with edits.
  case replaced

  public init(from old: [FullMessage], to new: [FullMessage]) {
    if old.count == new.count, zip(old, new).allSatisfy({ $0.id == $1.id }) {
      var changed = Set<Int64>()
      for (lhs, rhs) in zip(old, new) where lhs != rhs {
        changed.insert(rhs.id)
      }
      self = changed.isEmpty ? .unchanged : .updated(changed)
      return
    }

    let oldIDs = Set(old.map(\.id))
    let newIDs = Set(new.map(\.id))
    if new.count > old.count, oldIDs.isSubset(of: newIDs),
       new.filter({ oldIDs.contains($0.id) }).elementsEqual(old)
    {
      self = .inserted(newIDs.subtracting(oldIDs))
      return
    }
    if new.count < old.count, newIDs.isSubset(of: oldIDs),
       old.filter({ newIDs.contains($0.id) }).elementsEqual(new)
    {
      self = .removed(oldIDs.subtracting(newIDs))
      return
    }
    self = .replaced
  }
}

public extension MessageWindowDiff {
  /// Whether every message of `old` is in `new`, in the same order (new ones may sit anywhere
  /// between them).
  static func keepsOrder(of old: [FullMessage], in new: [FullMessage]) -> Bool {
    var remaining = old[...]
    for message in new where message.id == remaining.first?.id {
      remaining = remaining.dropFirst()
    }
    return remaining.isEmpty
  }

  /// The messages kept from `old` to `new` that a list redraws after rows moved or were inserted
  /// between them: those named in `changedIDs`, and those whose message above or below is no
  /// longer the same one, since grouping (first or last in a run, the avatar) follows the
  /// neighbours. Messages new to `new` are not included. O(n).
  static func messagesToRedraw(
    from old: [FullMessage], to new: [FullMessage], changedIDs: Set<Int64>
  ) -> Set<Int64> {
    var oldIndex: [Int64: Int] = [:]
    oldIndex.reserveCapacity(old.count)
    for (index, message) in old.enumerated() { oldIndex[message.id] = index }
    var redraw = Set<Int64>()
    for (index, message) in new.enumerated() {
      guard let was = oldIndex[message.id] else { continue }
      if changedIDs.contains(message.id) {
        redraw.insert(message.id)
        continue
      }
      let above = index > 0 ? new[index - 1].id : nil
      let below = index + 1 < new.count ? new[index + 1].id : nil
      let wasAbove = was > 0 ? old[was - 1].id : nil
      let wasBelow = was + 1 < old.count ? old[was + 1].id : nil
      if above != wasAbove || below != wasBelow { redraw.insert(message.id) }
    }
    return redraw
  }
}
