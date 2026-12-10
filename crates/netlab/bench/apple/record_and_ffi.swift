import Foundation
import Darwin

@_silgen_name("corebench_round_trip_raw") func rustRoundTripRaw(_ a: UnsafePointer<UInt8>?, _ an: Int, _ b: UnsafePointer<UInt8>?, _ bn: Int) -> UInt32
@_silgen_name("corebench_pair_new") func rustPairNew() -> OpaquePointer
@_silgen_name("corebench_pair_rpc") func rustPairRPC(_ pair: OpaquePointer, _ a: UnsafePointer<UInt8>?, _ an: Int, _ b: UnsafePointer<UInt8>?, _ bn: Int, _ carry: @convention(c) (UnsafePointer<UInt8>?, Int) -> Void) -> UInt32

func now() -> UInt64 { DispatchTime.now().uptimeNanoseconds }
func per(_ name: String, _ rounds: Int, _ body: () -> Void) {
    for _ in 0..<min(rounds, 2_000) { body() }
    let start = now()
    for _ in 0..<rounds { body() }
    let us = Double(now() - start) / Double(rounds) / 1_000
    print(String(format: "%-48@ %9.2f µs", name as NSString, us))
}
func rssMB() -> Double {
    var info = mach_task_basic_info()
    var count = mach_msg_type_number_t(MemoryLayout<mach_task_basic_info>.size / MemoryLayout<natural_t>.size)
    _ = withUnsafeMutablePointer(to: &info) {
        $0.withMemoryRebound(to: integer_t.self, capacity: Int(count)) { task_info(mach_task_self_, task_flavor_t(MACH_TASK_BASIC_INFO), $0, &count) }
    }
    return Double(info.resident_size) / 1_048_576
}

let mode = CommandLine.arguments.dropFirst().first ?? "all"
let request = [UInt8](repeating: 3, count: 200)
let result = [UInt8](repeating: 4, count: 400)
var sink = 0

if mode == "all" || mode == "swift" {
    // The production Swift record layer (InlineKit SecureTransport, CommonCrypto).
    var key = [UInt8](repeating: 0, count: 256)
    for i in 0..<256 { key[i] = UInt8(truncatingIfNeeded: i &* 31 &+ 7) }
    let seconds: Int64 = 1_800_000_000
    func padding(_ body: Int) -> [UInt8] { [UInt8](repeating: 0x5a, count: 12 + ((16 - ((32 + body + 12) % 16)) % 16)) }
    func seal(_ body: [UInt8], _ direction: InlineProtocolDirection) -> [UInt8] {
        let messageID: Int64 = (seconds << 32) | (direction == .serverToClient ? 1 : 4)
        let fields = InlineEncryptedRecordFields(serverSalt: 1, sessionID: 2, messageID: messageID, sequenceNumber: 1, body: body)
        return try! InlineSecureTransport.encryptRecord(authKey: key, direction: direction, fields: fields, padding: padding(body.count))
    }
    func open(_ record: [UInt8], _ direction: InlineProtocolDirection) -> [UInt8] {
        try! InlineSecureTransport.decryptRecord(record, authKey: key, direction: direction, expectedSessionID: 2, validServerSalts: [1], nowSeconds: seconds).body
    }
    per("swift: record round trip (200 B up, 400 B down)", 50_000) {
        let up = seal(request, .clientToServer)
        sink &+= open(up, .clientToServer).count
        let down = seal(result, .serverToClient)
        sink &+= open(down, .serverToClient).count
    }
    let block = [UInt8](repeating: 1, count: 512)
    let k32 = [UInt8](repeating: 5, count: 32), iv = [UInt8](repeating: 6, count: 32)
    per("swift: aes-ige 512 B", 100_000) { sink &+= (try! InlineSecureTransport.aesIGEEncrypt(block, key: k32, iv: iv)).count }
}

if mode == "all" || mode == "rust" {
    let before = rssMB()
    let records = Records()
    let client = Client()
    let server = Server(sessionId: client.sessionId())
    _ = server.receive(frames: client.invoke(payload: Data([1, 1, 1, 1, 1, 1, 1, 1])))
    let after = rssMB()
    let req = Data(request), res = Data(result)
    per("rust via uniffi: record round trip (1 call)", 50_000) { sink &+= Int(records.roundTrip(request: req, result: res)) }
    per("rust via uniffi: session RPC (client+server, 4 calls)", 20_000) {
        let ids = server.receive(frames: client.invoke(payload: req))
        for frame in server.reply(messageId: ids[0], payload: res) {
            for event in client.frame(frame: frame) {
                if case .result = event { sink &+= 1 }
            }
        }
    }
    for (count, text) in [(UInt32(1), UInt32(80)), (50, 80), (100, 400)] {
        let bytes = makeUpdates(count: count, textLen: text)
        per("rust via uniffi: decode \(count) updates (\(bytes.count) B)", 20_000) { sink &+= Int(decodeUpdates(bytes: bytes)) }
    }
    per("rust via C ABI: record round trip (zero copy)", 50_000) {
        sink &+= Int(request.withUnsafeBufferPointer { a in result.withUnsafeBufferPointer { b in rustRoundTripRaw(a.baseAddress, a.count, b.baseAddress, b.count) } })
    }
    let pair = rustPairNew()
    per("rust via C ABI: session RPC (frames via callback)", 20_000) {
        sink &+= Int(request.withUnsafeBufferPointer { a in result.withUnsafeBufferPointer { b in
            rustPairRPC(pair, a.baseAddress, a.count, b.baseAddress, b.count) { _, _ in }
        } })
    }
    print(String(format: "rss: %.1f MB before rust objects, %.1f MB after", before, after))
}
print("checksum \(sink)")
