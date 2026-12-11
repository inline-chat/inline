import CTinyASR
import Foundation

/// tinyasr (github.com/dkaraush/tinyasr, GPL-3.0-or-later): the Zipformer recognizer behind Telegram's on-device
/// voice-to-text. Pure Rust on the CPU, ~30 MB language packs, instant load. Best Persian we measured.
///
/// Covers every language of the user's that some pack writes, not one pack: `SpeechLanguageDetector` (tinylid) hears
/// which of them a recording is in, and only that language's pack decodes it, with the language fixed. tinyasr's own multi-language mode decodes in every language and keeps the surest, which is slower and
/// measured worse (en-ru-uk on chat: 14.1% WER vs 10.9% with the language given).
final class TinyASREngine: LocalSpeechEngine, @unchecked Sendable {
  let model: DictationEngine = .tinyasr

  private let fixedLanguages: TinyASRLanguages?
  private let lock = NSLock()
  private var packs: [TinyASRPack: OpaquePointer] = [:]

  /// `languages` nil follows the user's languages as they change (`TinyASRLanguages.current`).
  init(languages: TinyASRLanguages? = nil) {
    fixedLanguages = languages
  }

  private var languages: TinyASRLanguages { fixedLanguages ?? .current }
  private static var directory: URL { LocalSpeechStorage.directory(for: .tinyasr) }
  private var vadURL: URL { Self.directory.appendingPathComponent("silero_vad.onnx") }
  private func url(for pack: TinyASRPack) -> URL { Self.directory.appendingPathComponent("\(pack.rawValue).tzf") }

  private static func files(for languages: TinyASRLanguages) -> [(name: String, url: URL)] {
    (["silero_vad.onnx"] + languages.packs.map { "\($0.rawValue).tzf" }).map { ($0, directory.appendingPathComponent($0)) }
  }

  /// Everything `languages` needs is on disk.
  static func hasFiles(for languages: TinyASRLanguages) -> Bool {
    files(for: languages).allSatisfy { FileManager.default.fileExists(atPath: $0.url.path) }
      && (!languages.needsIdentification || SpeechLanguageDetector.shared.isInstalled)
  }

  func isInstalled() async -> Bool { Self.hasFiles(for: languages) }

  private var detector: SpeechLanguageDetector { .shared }

  /// Downloads what the user's languages need, then loads the language detector and the first language's pack. Other packs
  /// load when a recording needs them (~0.1 s, they are memory-mapped).
  func prepare(progress: @escaping @Sendable (Double) -> Void) async throws {
    let languages = languages
    let identifier = languages.needsIdentification ? [(SpeechLanguageDetector.fileName, detector.fileURL)] : []
    let downloads = (Self.files(for: languages) + identifier)
      .filter { !FileManager.default.fileExists(atPath: $0.url.path) }
    let count = Double(downloads.count)
    for (index, file) in downloads.enumerated() {
      let base = Double(index) / count
      try await TinyASRDownload.fetch(name: file.name, to: file.url) { fraction in
        progress(0.95 * (base + fraction / count))
      }
    }
    if languages.needsIdentification { try detector.load() }
    try lock.withLock { _ = try loadedPack(languages.pack(for: languages.codes[0])) }
    progress(1)
  }

  func transcribe(fileURL: URL, language: String?) async throws -> String {
    try await prepare(progress: { _ in })
    let languages = languages
    var samples = try LocalSpeechAudio.samples(from: fileURL)
    let code = try language.flatMap { languages.codes.contains($0) ? $0 : nil }
      ?? detector.detect(samples: samples, among: languages.codes)
    return try lock.withLock { () -> String in
      let models = try loadedPack(languages.pack(for: code))
      // File mode starts a piece only where Silero hears speech; a clip that starts or ends on a word loses it.
      let rate = 16_000
      samples = [Float](repeating: 0, count: rate / 2) + samples + [Float](repeating: 0, count: rate)
      let file = samples.withUnsafeBufferPointer { tinyasr_file_new(models, $0.baseAddress, $0.count, code, 0) }
      defer { tinyasr_file_free(file) }
      var text = ""
      while let json = tinyasr_file_next(file) {
        guard let words = try? JSONDecoder().decode([TinyASRWord].self, from: Data(String(cString: json).utf8)) else {
          continue
        }
        for word in words {
          if !(word.join ?? false), !text.isEmpty { text += " " }
          text += word.text
        }
      }
      return text
    }
  }

  /// Call with `lock` held.
  private func loadedPack(_ pack: TinyASRPack) throws -> OpaquePointer {
    if let models = packs[pack] { return models }
    let packURL = url(for: pack)
    let asr = try Data(contentsOf: packURL, options: .alwaysMapped)
    let vad = try Data(contentsOf: vadURL, options: .alwaysMapped)
    var error = [CChar](repeating: 0, count: 256)
    let loaded = asr.withUnsafeBytes { asrBytes in
      vad.withUnsafeBytes { vadBytes in
        tinyasr_load(
          asrBytes.bindMemory(to: UInt8.self).baseAddress, asrBytes.count,
          vadBytes.bindMemory(to: UInt8.self).baseAddress, vadBytes.count,
          &error, error.count
        )
      }
    }
    guard let loaded else {
      // A file from an older or newer library version: drop it so the next try downloads a fresh one.
      try? FileManager.default.removeItem(at: packURL)
      let reason = String(decoding: error.prefix { $0 != 0 }.map { UInt8(bitPattern: $0) }, as: UTF8.self)
      throw LocalSpeechError.modelUnavailable("tinyasr: \(reason)")
    }
    // The library's own threads don't inherit QoS on Darwin; GCD's do. Spread over the performance cores.
    tinyasr_set_parallel_for(loaded, { _, count, task, context in
      nonisolated(unsafe) let context = context
      DispatchQueue.concurrentPerform(iterations: count) { task?(context, $0) }
    }, nil, UInt32(Self.performanceCores))
    packs[pack] = loaded
    return loaded
  }

  func unload() async {
    lock.withLock {
      packs.values.forEach { tinyasr_free($0) }
      packs = [:]
    }
    detector.unload()
  }

  private static let performanceCores: Int = {
    var cores: Int32 = 0
    var size = MemoryLayout<Int32>.size
    guard sysctlbyname("hw.perflevel0.physicalcpu", &cores, &size, nil, 0) == 0, cores > 0 else {
      return max(1, ProcessInfo.processInfo.activeProcessorCount / 2)
    }
    return Int(cores)
  }()
}

private struct TinyASRWord: Decodable {
  let text: String
  let join: Bool?
}

/// The languages a user dictates in that tinyasr writes, and the packs that write them.
public struct TinyASRLanguages: Equatable, Sendable {
  /// ISO 639-1 codes in the user's order (keyboards, then preferred languages), at most `limit`. Never empty.
  public let codes: [String]

  /// More candidates make tinylid's pick harder and the download bigger; Telegram also stops at four.
  public static let limit = 4

  /// Keeps the codes some pack writes, once each, in order; English when none is left.
  public init(codes: [String]) {
    var kept: [String] = []
    for code in codes where !kept.contains(code) && kept.count < Self.limit {
      if TinyASRPack.allCases.contains(where: { $0.languages.contains(code) }) { kept.append(code) }
    }
    self.codes = kept.isEmpty ? ["en"] : kept
  }

  /// The pack that writes `code`. English, which every "en-" pack has, always goes to the one with the best English
  /// (en-ru-uk measured 8.6% WER on FLEURS English vs en-fa's 11.1%, 10.9% vs 19.4% on chat sentences), even when
  /// that costs one more download beside the user's other packs. en-es-it-pt measured worse (11.1%, 17.9% on chat).
  public func pack(for code: String) -> TinyASRPack {
    if code == "en" { return .enRuUk }
    return TinyASRPack.allCases.first { $0.languages.contains(code) } ?? .enRuUk
  }

  /// Every pack the codes need, once each, in order.
  public var packs: [TinyASRPack] {
    codes.map(pack(for:)).reduce(into: []) { if !$0.contains($1) { $0.append($1) } }
  }

  /// One language needs no identification.
  public var needsIdentification: Bool { codes.count > 1 }

  /// Everything a first use downloads: the packs, the 1.9 MB voice detector and, for more than one language, the
  /// 3.9 MB identifier (gzipped sizes).
  public var downloadSize: Int64 {
    packs.reduce(0) { $0 + $1.downloadSize } + 1_900_000 + (needsIdentification ? 3_900_000 : 0)
  }

  /// "English and Persian".
  public var names: String {
    ListFormatter.localizedString(byJoining: codes.map { Locale.current.localizedString(forLanguageCode: $0) ?? $0 })
  }

  /// The user's languages (`SpeechLanguages.current`) that tinyasr writes.
  public static var current: TinyASRLanguages { TinyASRLanguages(codes: SpeechLanguages.current) }
}

/// tinyasr's language packs, as named in its repo.
public enum TinyASRPack: String, CaseIterable, Sendable {
  case enFa = "en-fa"
  case enRuUk = "en-ru-uk"
  case enEsItPt = "en-es-it-pt"
  case enKm = "en-km"
  case frDe = "fr-de"
  case ar
  case trAz = "tr-az"
  case hiMrUr = "hi-mr-ur"
  case idMs = "id-ms"
  case plCsSk = "pl-cs-sk"
  case bgSrHrBsSlMk = "bg-sr-hr-bs-sl-mk"
  case nlSvNoDaIsAf = "nl-sv-no-da-is-af"
  case ko
  case zh
  case vi
  case uz

  public var languages: [String] { rawValue.split(separator: "-").map(String.init) }

  /// Gzipped size on GitHub.
  public var downloadSize: Int64 {
    let megabytes: Double = switch self {
    case .enFa, .enKm: 30.1
    case .enRuUk: 33.4
    case .enEsItPt: 32.2
    case .frDe: 32.3
    case .ar, .trAz, .idMs: 31.3
    case .hiMrUr, .plCsSk: 31.8
    case .bgSrHrBsSlMk, .vi: 36.8
    case .nlSvNoDaIsAf: 38.3
    case .ko: 37.8
    case .zh: 37.2
    case .uz: 34.2
    }
    return Int64(megabytes * 1_000_000)
  }
}

