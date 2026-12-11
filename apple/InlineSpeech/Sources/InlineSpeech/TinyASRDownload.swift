import Foundation

/// tinyasr packs, its voice detector and tinylid are gzipped in the tinyasr repo, pinned to the commit `vendor/tinyasr` was built from so the format
/// matches the linked library.
enum TinyASRDownload {
  static let commit = "8ca4715e57fce38e7e48a3fc2558776dd29b1d53"

  static func fetch(name: String, to destination: URL, progress: @escaping @Sendable (Double) -> Void) async throws {
    let url = URL(string: "https://raw.githubusercontent.com/dkaraush/tinyasr/\(commit)/models/\(name).gz")!
    let (bytes, response) = try await URLSession.shared.bytes(from: url)
    guard (response as? HTTPURLResponse)?.statusCode == 200 else {
      throw LocalSpeechError.modelUnavailable("tinyasr download failed for \(name)")
    }
    let expected = max(response.expectedContentLength, 1)
    var data = Data()
    data.reserveCapacity(Int(expected))
    var lastReported = 0.0
    for try await byte in bytes {
      data.append(byte)
      if data.count % 262_144 == 0 {
        let fraction = min(1, Double(data.count) / Double(expected))
        if fraction - lastReported >= 0.01 {
          lastReported = fraction
          progress(fraction)
        }
      }
    }
    let unzipped = try gunzip(data)
    try FileManager.default.createDirectory(at: destination.deletingLastPathComponent(), withIntermediateDirectories: true)
    let partial = destination.appendingPathExtension("partial")
    try unzipped.write(to: partial, options: .atomic)
    _ = try? FileManager.default.removeItem(at: destination)
    try FileManager.default.moveItem(at: partial, to: destination)
    progress(1)
  }

  /// RFC 1952: skip the gzip header and trailer, inflate the raw deflate stream between them.
  static func gunzip(_ data: Data) throws -> Data {
    let bytes = [UInt8](data)
    guard bytes.count > 18, bytes[0] == 0x1F, bytes[1] == 0x8B, bytes[2] == 8 else {
      throw LocalSpeechError.modelUnavailable("tinyasr download is not gzip")
    }
    let flags = bytes[3]
    var offset = 10
    if flags & 0x04 != 0 { offset += 2 + Int(bytes[offset]) | Int(bytes[offset + 1]) << 8 }
    if flags & 0x08 != 0 { while offset < bytes.count, bytes[offset] != 0 { offset += 1 }; offset += 1 }
    if flags & 0x10 != 0 { while offset < bytes.count, bytes[offset] != 0 { offset += 1 }; offset += 1 }
    if flags & 0x02 != 0 { offset += 2 }
    guard offset < bytes.count - 8 else { throw LocalSpeechError.modelUnavailable("tinyasr download is truncated") }
    let deflated = Data(bytes[offset ..< bytes.count - 8])
    return try (deflated as NSData).decompressed(using: .zlib) as Data
  }
}
