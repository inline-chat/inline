import Foundation

@_silgen_name("corebench_decode_raw") func rustDecodeRaw(_ bytes: UnsafePointer<UInt8>?, _ len: Int) -> UInt32

func now() -> UInt64 { DispatchTime.now().uptimeNanoseconds }
func per(_ name: String, _ rounds: Int, _ body: () -> Void) {
    for _ in 0..<min(rounds, 1_000) { body() }
    let start = now()
    for _ in 0..<rounds { body() }
    print(String(format: "%-48@ %9.2f µs", name as NSString, Double(now() - start) / Double(rounds) / 1_000))
}
var sink = 0
let dir = CommandLine.arguments[1]
for name in ["1", "50", "100"] {
    let data = try! Data(contentsOf: URL(fileURLWithPath: "\(dir)/updates-\(name).bin"))
    per("swiftprotobuf: decode \(name) updates (\(data.count) B)", name == "100" ? 5_000 : 20_000) {
        sink &+= (try! UpdatesPayload(serializedBytes: data)).updates.count
    }
    per("rust via C ABI: decode \(name) updates (zero copy)", 20_000) {
        sink &+= Int(data.withUnsafeBytes { rustDecodeRaw($0.bindMemory(to: UInt8.self).baseAddress, $0.count) })
    }
}
print("checksum \(sink)")
