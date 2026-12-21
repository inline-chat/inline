import Foundation

public extension MessageClipboardDocument {
  /// One message of several copied together.
  struct MessagePart: Equatable, Sendable {
    public var senderId: Int64
    public var senderName: String
    public var blocks: [Block]

    public init(senderId: Int64, senderName: String, blocks: [Block]) {
      self.senderId = senderId
      self.senderName = senderName
      self.blocks = blocks
    }
  }

  /// Messages in the order given, naming the sender whenever it changes when several people wrote
  /// them. A message with nothing to copy, such as a photo, is left out.
  init(messages: [MessagePart]) {
    let written = messages.filter { !$0.blocks.isEmpty }
    let namesSenders = Set(written.map(\.senderId)).count > 1
    var blocks: [Block] = []
    var lastSender: Int64?
    for message in written {
      if namesSenders, message.senderId != lastSender { blocks.append(.sender(message.senderName)) }
      lastSender = message.senderId
      blocks += message.blocks
    }
    self.init(blocks: blocks)
  }
}
