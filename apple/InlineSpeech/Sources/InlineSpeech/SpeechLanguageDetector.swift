import CTinyASR
import Foundation

/// Which language someone is speaking, with Telegram's tinylid (vendor/tinylid, GPL-3; 4 MB download, 58 languages,
/// CPU). It is limited to the candidates given, so a close language the user doesn't speak counts as one they do
/// (Belarusian as Russian) rather than as a miss. 125/125 right on our bench clips with en/fa/ar/ru/de candidates.
public final class SpeechLanguageDetector: @unchecked Sendable {
  public static let shared = SpeechLanguageDetector()

  static let fileName = "tinylid.bin"
  /// Seconds tinylid hears. ~97% right at 5 s of speech, ~99% on whole clips; cost grows with length (max 30 s).
  static let window = 12

  private let lock = NSLock()
  private var model: OpaquePointer?

  var fileURL: URL { LocalSpeechStorage.directory.appendingPathComponent("tinylid/\(Self.fileName)") }
  public var isInstalled: Bool { FileManager.default.fileExists(atPath: fileURL.path) }

  /// Downloads the model if needed (~3.9 MB).
  public func download(progress: @escaping @Sendable (Double) -> Void = { _ in }) async throws {
    guard !isInstalled else { return progress(1) }
    try await TinyASRDownload.fetch(name: Self.fileName, to: fileURL, progress: progress)
  }

  /// Loads the downloaded model (copied into memory, ~31 MB as floats).
  public func load() throws {
    try lock.withLock { _ = try loaded() }
  }

  /// The likeliest of `candidates` (ISO 639-1) for 16 kHz mono samples. One candidate is returned as is; a tie or
  /// a language tinylid doesn't know goes to the earlier candidate.
  public func detect(samples: [Float], among candidates: [String]) throws -> String {
    guard let first = candidates.first else { return "en" }
    guard candidates.count > 1 else { return first }
    return try lock.withLock {
      let model = try loaded()
      let count = Int(tinylid_num_languages(model))
      var probabilities = [Float](repeating: 0, count: count)
      let heard = samples.prefix(Self.window * 16_000)
      let status = heard.withUnsafeBufferPointer {
        tinylid_predict(model, $0.baseAddress, $0.count, 16_000, 0, &probabilities)
      }
      guard status == 0 else { return first }
      tinylid_restrict(model, probabilities, candidates.joined(separator: ","), &probabilities)
      var scores: [String: Float] = [:]
      for index in 0 ..< count {
        guard let label = tinylid_language(model, UInt32(index)) else { continue }
        scores[String(cString: label)] = probabilities[index]
      }
      return candidates.max { (scores[$0] ?? 0) < (scores[$1] ?? 0) } ?? first
    }
  }

  /// Same, for an audio file (downloads the model first if needed).
  public func detect(fileURL: URL, among candidates: [String]) async throws -> String {
    guard candidates.count > 1 else { return candidates.first ?? "en" }
    try await download()
    return try detect(samples: LocalSpeechAudio.samples(from: fileURL), among: candidates)
  }

  public func unload() {
    lock.withLock {
      tinylid_free(model)
      model = nil
    }
  }

  /// Call with `lock` held.
  private func loaded() throws -> OpaquePointer {
    if let model { return model }
    let bytes = try Data(contentsOf: fileURL, options: .alwaysMapped)
    let loaded = bytes.withUnsafeBytes { tinylid_load($0.bindMemory(to: UInt8.self).baseAddress, $0.count) }
    guard let loaded else {
      try? FileManager.default.removeItem(at: fileURL)
      throw LocalSpeechError.modelUnavailable("tinylid: unreadable model")
    }
    model = loaded
    return loaded
  }
}
