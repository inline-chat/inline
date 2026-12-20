import Foundation

enum VideoContainer {
  /// Whether the file is WebM, MKV, FLV or WMV, by its first bytes: formats Apple's frameworks
  /// can't open on any device. Nothing can be read from or removed from such a file, so when it
  /// can't be converted either, it goes as it is rather than not at all.
  static func isUnsupportedBySystem(_ url: URL) -> Bool {
    guard let handle = try? FileHandle(forReadingFrom: url) else { return false }
    defer { try? handle.close() }
    guard let start = try? handle.read(upToCount: 8) else { return false }
    let signatures: [[UInt8]] = [
      [0x1A, 0x45, 0xDF, 0xA3], // WebM and MKV
      [0x46, 0x4C, 0x56, 0x01], // FLV
      [0x30, 0x26, 0xB2, 0x75, 0x8E, 0x66, 0xCF, 0x11], // WMV
    ]
    return signatures.contains { start.starts(with: $0) }
  }
}

public extension VideoCompressor {
  /// Whether a video can only go as a plain file if it can't be converted.
  static func systemCannotOpen(_ url: URL) -> Bool {
    VideoContainer.isUnsupportedBySystem(url)
  }
}
