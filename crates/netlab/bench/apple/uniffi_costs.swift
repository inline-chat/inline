import Foundation

final class Counter: Sink, @unchecked Sendable {
    var events = 0
    var bytes = 0
    func onEvent(kind: UInt32, payload: Data) { events += 1; bytes += payload.count }
}

func now() -> UInt64 { DispatchTime.now().uptimeNanoseconds }
func measure(_ name: String, _ n: Int, _ body: (Int) -> Void) {
    for i in 0..<min(n, 10_000) { body(i) }
    let start = now()
    for i in 0..<n { body(i) }
    let ns = Double(now() - start) / Double(n)
    print(String(format: "%-34@ %9.0f ns", name as NSString, ns))
}

let sink = Counter()
let core = Core(sink: sink)
var acc: UInt64 = 0
measure("tick(u64) -> u64", 2_000_000) { acc &+= core.tick(value: UInt64($0)) }
let small = Data(repeating: 1, count: 64)
let kb = Data(repeating: 1, count: 1024)
let big = Data(repeating: 1, count: 64 * 1024)
measure("send(64 B)", 1_000_000) { _ in acc &+= core.send(payload: small) }
measure("send(1 KB)", 1_000_000) { _ in acc &+= core.send(payload: kb) }
measure("send(64 KB)", 50_000) { _ in acc &+= core.send(payload: big) }
measure("read(50 rows)", 100_000) { _ in acc &+= UInt64(core.read(count: 50).count) }
measure("emit 1 event (64 B) per call", 1_000_000) { _ in core.emit(count: 1, size: 64) }
let start = now()
core.emit(count: 1_000_000, size: 256)
print(String(format: "%-34@ %9.0f ns", "callback per event (256 B)" as NSString, Double(now() - start) / 1e6))
print("checksum \(acc) \(sink.events)")
