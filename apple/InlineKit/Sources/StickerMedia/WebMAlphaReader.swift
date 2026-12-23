import Foundation

/// The VP9 packets of a video sticker. WebM keeps transparency as a second VP9 stream beside each
/// picture (BlockAdditional), which libwebm's parser and Apple's frameworks skip. The server checks
/// stickers before anyone gets them; every size is still checked against the bytes that are there.
struct WebMAlphaReader {
  struct Frame {
    /// Seconds from the first frame.
    var start: TimeInterval
    var color: Range<Int>
    var alpha: Range<Int>?
  }

  let width: Int
  let height: Int
  let frames: [Frame]
  let duration: TimeInterval

  static let maximumFrames = 1_000

  init?(_ bytes: UnsafeRawBufferPointer) {
    var parser = Parser(bytes: bytes)
    guard let track = parser.parse(), let first = parser.frames.first, let last = parser.frames.last else { return nil }
    width = track.width
    height = track.height
    frames = parser.frames.map { Frame(start: $0.start - first.start, color: $0.color, alpha: $0.alpha) }
    let span = last.start - first.start
    let frame = track.frameDuration ?? (frames.count > 1 ? span / Double(frames.count - 1) : 0)
    duration = span + frame
    guard duration.isFinite, duration >= 0, duration < 60,
          zip(frames, frames.dropFirst()).allSatisfy({ $0.start <= $1.start })
    else { return nil }
  }
}

private struct Parser {
  struct Track {
    var number: UInt64
    var width: Int
    var height: Int
    var frameDuration: TimeInterval?
  }

  private struct Element {
    var id: UInt64
    var body: Range<Int>
  }

  private enum ID {
    static let ebml: UInt64 = 0x1A45_DFA3
    static let segment: UInt64 = 0x1853_8067
    static let info: UInt64 = 0x1549_A966
    static let timestampScale: UInt64 = 0x2AD7B1
    static let tracks: UInt64 = 0x1654_AE6B
    static let trackEntry: UInt64 = 0xAE
    static let trackNumber: UInt64 = 0xD7
    static let trackType: UInt64 = 0x83
    static let codec: UInt64 = 0x86
    static let defaultDuration: UInt64 = 0x23E383
    static let video: UInt64 = 0xE0
    static let pixelWidth: UInt64 = 0xB0
    static let pixelHeight: UInt64 = 0xBA
    static let cluster: UInt64 = 0x1F43_B675
    static let timestamp: UInt64 = 0xE7
    static let simpleBlock: UInt64 = 0xA3
    static let blockGroup: UInt64 = 0xA0
    static let block: UInt64 = 0xA1
    static let blockAdditions: UInt64 = 0x75A1
    static let blockMore: UInt64 = 0xA6
    static let blockAddID: UInt64 = 0xEE
    static let blockAdditional: UInt64 = 0xA5
    /// What can follow a cluster that was written without its size.
    static let topLevel: Set<UInt64> = [
      info, tracks, cluster, 0x114D_9B74, 0x1C53_BB6B, 0x1254_C367, 0x1941_A469, 0x1043_A770,
    ]
  }

  let bytes: UnsafeRawBufferPointer
  var frames: [WebMAlphaReader.Frame] = []
  private var scale: UInt64 = 1_000_000
  private var track: Track?

  init(bytes: UnsafeRawBufferPointer) { self.bytes = bytes }

  mutating func parse() -> Track? {
    guard let top = elements(in: 0 ..< bytes.count, until: ID.segment), top.first?.id == ID.ebml,
          let segment = top.last, segment.id == ID.segment, let parts = elements(in: segment.body)
    else { return nil }
    for part in parts {
      switch part.id {
      case ID.info:
        guard let items = elements(in: part.body) else { return nil }
        for item in items where item.id == ID.timestampScale { scale = number(item) }
      case ID.tracks:
        guard let entries = elements(in: part.body) else { return nil }
        for entry in entries where entry.id == ID.trackEntry && track == nil { track = readTrack(entry) }
        if track == nil { return nil }
      case ID.cluster:
        guard readCluster(part) else { return nil }
      default: break
      }
    }
    return track
  }

  private mutating func readCluster(_ cluster: Element) -> Bool {
    guard let items = elements(in: cluster.body, inCluster: true) else { return false }
    var time: UInt64 = 0
    for item in items {
      switch item.id {
      case ID.timestamp: time = number(item)
      case ID.simpleBlock:
        guard addBlock(item, clusterTime: time, alpha: nil) else { return false }
      case ID.blockGroup:
        guard let parts = elements(in: item.body) else { return false }
        let alpha = parts.first { $0.id == ID.blockAdditions }.flatMap(readAlpha)
        if let block = parts.first(where: { $0.id == ID.block }),
           !addBlock(block, clusterTime: time, alpha: alpha) { return false }
      default: break
      }
    }
    return true
  }

  private mutating func addBlock(_ block: Element, clusterTime: UInt64, alpha: Range<Int>?) -> Bool {
    guard let track, let number = variable(at: block.body.lowerBound, end: block.body.upperBound, keepsMarker: false)
    else { return false }
    let head = block.body.lowerBound + number.size
    guard head + 3 < block.body.upperBound else { return false }
    guard number.value == track.number else { return true }
    // Laced: several frames in a block, which video never is.
    guard bytes[head + 2] & 0x06 == 0, frames.count < WebMAlphaReader.maximumFrames else { return false }
    let offset = Int16(bitPattern: UInt16(bytes[head]) << 8 | UInt16(bytes[head + 1]))
    let start = (Double(clusterTime) + Double(offset)) * Double(scale) / 1_000_000_000
    frames.append(.init(start: start, color: head + 3 ..< block.body.upperBound, alpha: alpha))
    return true
  }

  private func readTrack(_ entry: Element) -> Track? {
    var track = Track(number: 0, width: 0, height: 0)
    var isVideo = false
    var isVP9 = false
    for item in elements(in: entry.body) ?? [] {
      switch item.id {
      case ID.trackNumber: track.number = number(item)
      case ID.trackType: isVideo = number(item) == 1
      case ID.codec: isVP9 = bytes[item.body].starts(with: "V_VP9".utf8)
      case ID.defaultDuration: track.frameDuration = Double(number(item)) / 1_000_000_000
      case ID.video:
        for field in elements(in: item.body) ?? [] {
          if field.id == ID.pixelWidth { track.width = Int(clamping: number(field)) }
          if field.id == ID.pixelHeight { track.height = Int(clamping: number(field)) }
        }
      default: break
      }
    }
    return isVideo && isVP9 && track.width > 0 && track.height > 0 ? track : nil
  }

  private func readAlpha(_ additions: Element) -> Range<Int>? {
    for more in elements(in: additions.body) ?? [] where more.id == ID.blockMore {
      let items = elements(in: more.body) ?? []
      let id = items.first { $0.id == ID.blockAddID }.map(number) ?? 1
      if id == 1, let payload = items.first(where: { $0.id == ID.blockAdditional }), !payload.body.isEmpty {
        return payload.body
      }
    }
    return nil
  }

  // MARK: EBML

  /// The elements in a range, up to and including the first `until`. Nil when one doesn't fit.
  private func elements(in range: Range<Int>, until last: UInt64? = nil, inCluster: Bool = false) -> [Element]? {
    var found: [Element] = []
    var at = range.lowerBound
    while at < range.upperBound {
      guard let id = variable(at: at, end: range.upperBound, keepsMarker: true) else { return nil }
      if inCluster, ID.topLevel.contains(id.value) { break }
      guard let size = variable(at: at + id.size, end: range.upperBound, keepsMarker: false) else { return nil }
      let start = at + id.size + size.size
      let end: Int
      if !size.isUnknown {
        guard size.value <= UInt64(range.upperBound - start) else { return nil }
        end = start + Int(size.value)
      } else if id.value == ID.segment {
        end = range.upperBound
      } else if id.value == ID.cluster {
        guard let inside = elements(in: start ..< range.upperBound, inCluster: true) else { return nil }
        end = inside.last?.body.upperBound ?? start
      } else {
        return nil
      }
      found.append(Element(id: id.value, body: start ..< end))
      if id.value == last { break }
      at = end
    }
    return found
  }

  private func variable(at: Int, end: Int, keepsMarker: Bool) -> (value: UInt64, size: Int, isUnknown: Bool)? {
    guard at < end, bytes[at] != 0 else { return nil }
    let size = bytes[at].leadingZeroBitCount + 1
    guard at + size <= end else { return nil }
    let mask = UInt64(0xFF >> size)
    var value = keepsMarker ? UInt64(bytes[at]) : UInt64(bytes[at]) & mask
    for index in at + 1 ..< at + size { value = value << 8 | UInt64(bytes[index]) }
    return (value, size, !keepsMarker && value == (1 << UInt64(7 * size)) - 1)
  }

  private func number(_ element: Element) -> UInt64 {
    bytes[element.body].suffix(8).reduce(0) { $0 << 8 | UInt64($1) }
  }
}
