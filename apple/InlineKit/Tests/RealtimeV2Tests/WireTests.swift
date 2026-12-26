import InlineProtocol
import RealtimeCore
import Testing

@testable import RealtimeV2

@Suite("Wire")
struct WireTests {
  private let request = InlineProtocol.RpcCall.with { $0.method = .getMe }

  private func call(_ id: UInt64) -> CallID { CallID(id) }

  private func opened(acknowledges: Bool = false) -> Wire {
    var wire = Wire()
    wire.begin(Attempt(1))
    _ = wire.belongs(.connected)
    wire.opened(acknowledges: acknowledges)
    return wire
  }

  @Test("the late end of one link is not the end of the next")
  func lateEnd() {
    let end = TransportEvent.disconnected(errorDescription: nil)
    var wire = opened()
    let own = wire.belongs(end)
    _ = wire.ended()
    let between = wire.belongs(end)
    wire.begin(Attempt(2))
    let late = wire.belongs(end)
    let first = wire.belongs(.connecting)
    let next = wire.belongs(end)
    #expect([own, between, late, first, next] == [true, false, false, true, true])
  }

  @Test("a link that ends lets go of every call, and says which may have left")
  func release() {
    var wire = opened()
    let sent = wire.send(call(1), request)
    let waiting = wire.send(call(2), request)
    _ = wire.transmits(sent)
    let released = wire.ended()
    #expect(released.map(\.0) == [call(1), call(2)])
    #expect(released.map(\.transmitted) == [true, false])
    let (goes, taken) = (wire.transmits(waiting), wire.take(sent.message.id))
    #expect(!goes)
    #expect(taken == nil)
  }

  @Test("a ping behind the requests acknowledges those before it")
  func probe() throws {
    var wire = opened()
    let first = wire.send(call(1), request)
    _ = wire.transmits(first)
    let sent = wire.probeIfNeeded()
    let probe = try #require(sent)
    let second = wire.send(call(2), request)
    _ = wire.transmits(second)
    // One at a time.
    let another = wire.probeIfNeeded()
    #expect(another == nil)
    guard case let .acknowledged(calls) = wire.pong(probe.message.ping.nonce) else {
      Issue.record("The probe's pong acknowledges")
      return
    }
    #expect(calls == [call(1)])
    let next = wire.probeIfNeeded()
    #expect(next != nil)
  }

  @Test("a transport that acknowledges is not probed")
  func acknowledges() {
    var wire = opened(acknowledges: true)
    let message = wire.send(call(1), request)
    _ = wire.transmits(message)
    let probe = wire.probeIfNeeded()
    #expect(probe == nil)
  }

  @Test("message IDs only grow")
  func messageIDs() {
    var wire = opened()
    let ids = (0 ..< 1000).map { _ in wire.ping().message.id }
    #expect(ids == ids.sorted())
    #expect(Set(ids).count == ids.count)
  }
}
