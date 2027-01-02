import InlineProtocol

/// What a validated `getUpdates` page asks for. Every advanced sequence is
/// accounted for exactly once, as an update or a classified skip.
enum UpdatePage {
  /// Only a snapshot covering `through` can bring the bucket there.
  case repair(through: Int64, date: Int64, reason: RepairReason)
  /// Apply these updates and move the cursor to `through` (which may equal the
  /// start for an empty page).
  case apply(Content)

  struct Content {
    var through: Int64
    var date: Int64
    /// By sequence, ascending.
    var updates: [Update]
    var skipped: Set<Int64>
    var sidecars: UpdateSidecars?
    var isFinal: Bool
  }

  /// A server response this client cannot trust, and why.
  struct Malformed: Error {
    var reason: StaticString
  }

  init(from start: Int64, _ response: GetUpdatesResult) throws(Malformed) {
    switch response.resultType {
    case .tooLong:
      guard response.seq > start else { throw Malformed(reason: "TOO_LONG did not advance") }
      self = .repair(through: response.seq, date: response.date, reason: .tooLong)
      return
    case .slice, .empty:
      break
    default:
      throw Malformed(reason: "invalid page result type")
    }
    let through = response.seq
    guard through >= start else { throw Malformed(reason: "page cursor moved backwards") }

    var seen = Set<Int64>()
    for update in response.updates {
      let seq = Int64(update.seq)
      guard seq > start, seq <= through else {
        throw Malformed(reason: "page update outside its cursor envelope")
      }
      guard seen.insert(seq).inserted else { throw Malformed(reason: "page repeated a sequence") }
    }
    var skipped = Set<Int64>()
    var needsSnapshot = false
    for skip in response.skippedSequences {
      guard skip.seq > start, skip.seq <= through else {
        throw Malformed(reason: "skipped sequence outside its cursor envelope")
      }
      // A reason this build does not know: a snapshot is always right.
      if skip.reason != .irrelevantToBucket { needsSnapshot = true }
      guard seen.insert(skip.seq).inserted else {
        throw Malformed(reason: "page accounted for a sequence twice")
      }
      skipped.insert(skip.seq)
    }
    guard Int64(seen.count) == through - start else {
      throw Malformed(reason: "page did not account for every advanced sequence")
    }
    if needsSnapshot {
      self = .repair(through: through, date: response.date, reason: .skipped)
      return
    }
    // The server marks a page empty whenever it carries no updates, even when
    // skipped sequences moved the cursor; only `final` says the head is reached.
    let isEmpty = response.resultType == .empty && through == start
    self = .apply(Content(
      through: through,
      date: response.date,
      // An update this build cannot read is accounted for and not applied: the
      // server is newer than the client.
      updates: response.updates.filter { $0.update != nil }.sorted { $0.seq < $1.seq },
      skipped: skipped,
      sidecars: response.hasSidecars && !response.sidecars.isEmpty ? response.sidecars : nil,
      isFinal: response.final || isEmpty
    ))
  }
}

private extension UpdateSidecars {
  var isEmpty: Bool {
    users.isEmpty && chats.isEmpty && dialogs.isEmpty && spaces.isEmpty && userGroups.isEmpty
  }
}
