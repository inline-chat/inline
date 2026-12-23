import Foundation
import InlineKit
import InlineProtocol

/// The messages one chat gets: albums and single messages, in order, the way the app sends the
/// same attachments. Random IDs are chosen once, so sending what is left after a failure can't
/// store anything twice.
struct ShareMessages: Sendable {
  enum Message: Sendable, Equatable {
    case single(SendMessageInput)
    case album(SendMultiMediaInput)
  }

  let peer: InputPeer
  /// Per file, then one for a message without files.
  private let randomIDs: [Int64]
  private let groupIDs: [Int64]
  private(set) var sentCount = 0

  init(peer: InputPeer, fileCount: Int) {
    self.peer = peer
    randomIDs = (0 ... fileCount).map { _ in Int64.random(in: 1 ... Int64.max) }
    groupIDs = (0 ... fileCount).map { _ in Int64.random(in: 1 ... Int64.max) }
  }

  mutating func markSent() { sentCount += 1 }

  struct Media: Sendable {
    var input: InputMedia
    /// Files go below the photos and videos of their album.
    var isDocument: Bool
  }

  func messages(text: String?, media: [Media], date: Date = Date()) -> [Message] {
    let sendDate = optimisticMessageTimestamp(for: date)
    guard !media.isEmpty else {
      guard let text else { return [] }
      return [.single(.with {
        $0.peerID = peer
        $0.randomID = randomIDs[randomIDs.count - 1]
        $0.temporarySendDate = sendDate
        $0.message = text
      })]
    }

    let runs = TransactionSendMessage.albumRuns(media.map { _ in true }).map { run in
      run.filter { !media[$0].isDocument } + run.filter { media[$0].isDocument }
    }
    // The text is the caption of whatever is first.
    let captioned = runs.first?.first
    return runs.enumerated().map { runIndex, run in
      if run.count == 1 {
        return .single(.with {
          $0.peerID = peer
          $0.randomID = randomIDs[run[0]]
          $0.temporarySendDate = sendDate
          $0.media = media[run[0]].input
          if let text, run[0] == captioned { $0.message = text }
        })
      }
      return .album(.with {
        $0.peerID = peer
        $0.groupedID = groupIDs[runIndex]
        $0.temporarySendDate = sendDate
        $0.items = run.map { index in
          .with {
            $0.randomID = randomIDs[index]
            $0.media = media[index].input
            if let text, index == captioned { $0.message = text }
          }
        }
      })
    }
  }
}
