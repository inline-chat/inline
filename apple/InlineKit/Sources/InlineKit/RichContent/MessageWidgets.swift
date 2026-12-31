import Foundation
import InlineProtocol

public enum MessageWidgetKey {
  /// One widget per message, so the message and its revision identify it. The
  /// key also names the widget's origin, so it stays DNS-safe.
  public static func make(message: Message, payload: BlockContentPayload) -> String {
    "m\(message.stableId)r\(String(UInt(bitPattern: payload.cacheSignature), radix: 36))"
  }

  public static func firstWidget(in blocks: [Block]) -> BlockWidget? {
    for block in blocks {
      switch block.kind {
      case let .widget(widget): return widget
      case let .disclosure(disclosure): if let found = firstWidget(in: disclosure.children) { return found }
      case let .quote(quote): if let found = firstWidget(in: quote.children) { return found }
      case let .callout(callout): if let found = firstWidget(in: callout.children) { return found }
      case let .list(list):
        for item in list.items { if let found = firstWidget(in: item.children) { return found } }
      default: break
      }
    }
    return nil
  }

  /// Follows a planner path: `.block(i)` steps into a block, `.listItem(i)` into a list item.
  public static func widget(at path: BlockContentPath, in content: BlockContent) -> BlockWidget? {
    var blocks = content.blocks
    var current: Block?
    for component in path.components {
      switch component {
      case let .block(index):
        if let parent = current {
          switch parent.kind {
          case let .disclosure(value): blocks = value.children
          case let .quote(value): blocks = value.children
          case let .callout(value): blocks = value.children
          case let .planProposal(value): blocks = value.children
          case let .approval(value): blocks = value.children
          default: break
          }
        }
        guard blocks.indices.contains(index) else { return nil }
        current = blocks[index]
      case let .listItem(index):
        guard case let .list(list)? = current?.kind, list.items.indices.contains(index) else { return nil }
        blocks = list.items[index].children
        current = nil
      case .albumImage, .part:
        return nil
      }
    }
    guard case let .widget(widget)? = current?.kind else { return nil }
    return widget
  }
}

/// A page in a message asking its bot to do something.
public enum MessageWidgetCalls {
  /// `payloadJSON` is the page's whole call, `{"name", "payload"}`; the server wants the payload alone.
  public static func send(name: String, payloadJSON: String, widgetID: String, message: Message) async throws {
    let payload: Data? = (try? JSONSerialization.jsonObject(with: Data(payloadJSON.utf8)) as? [String: Any])
      .flatMap { $0["payload"] }
      .flatMap { $0 is NSNull ? nil : try? JSONSerialization.data(withJSONObject: $0, options: [.fragmentsAllowed]) }
    _ = try await Api.realtime.callRpcDirect(
      method: .invokeMessageAction,
      input: .invokeMessageAction(.with {
        $0.peerID = message.peerId.toInputPeer()
        $0.messageID = message.messageId
        $0.actionID = widgetID
        $0.widgetCall = .with {
          $0.name = name
          if let payload { $0.payload = payload }
        }
      })
    )
  }
}
