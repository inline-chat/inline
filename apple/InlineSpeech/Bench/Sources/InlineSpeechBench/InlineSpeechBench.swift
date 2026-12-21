import Darwin
import Foundation
import InlineSpeech
#if BENCH_QWEN
import Qwen3ASR
#endif

/// Bench one on-device model over a manifest of recordings.
///
///     InlineSpeechBench <variant> <manifest.json> <results.json> [--models <dir>] [--hint]
///
/// Variants: apple, parakeet-v3, parakeet-ultra, parakeet-v2, whisper-turbo, qwen3-0.6b, qwen3-1.7b.
/// The manifest is `[{"set", "lang", "file", "ref"}]`; WER is scored separately by `score.py`.
@main
struct InlineSpeechBench {
  struct Item: Codable { let set: String; let lang: String; let file: String; let ref: String }
  struct Output: Codable {
    let set: String; let lang: String; let file: String; let ref: String
    let hyp: String; let seconds: Double; let audioSeconds: Double; let error: String?
  }
  struct Report: Codable {
    let variant: String; let prepareSeconds: Double; let firstRunSeconds: Double
    let peakRSSMB: Double; let items: [Output]
  }

  static func main() async throws {
    var args = Array(CommandLine.arguments.dropFirst())
    guard args.count >= 3 else {
      print("usage: InlineSpeechBench <variant> <manifest.json> <results.json> [--models dir] [--hint]")
      exit(2)
    }
    if let i = args.firstIndex(of: "--models") {
      LocalSpeechStorage.overrideDirectory = URL(fileURLWithPath: args[i + 1], isDirectory: true)
      args.removeSubrange(i ... i + 1)
    }
    let hint = args.contains("--hint")
    let variant = args[0]
    let items = try JSONDecoder().decode([Item].self, from: Data(contentsOf: URL(fileURLWithPath: args[1])))
    let outURL = URL(fileURLWithPath: args[2])

    let clock = ContinuousClock()
    let prepareStart = clock.now
    let transcribe: (URL, String?) async throws -> String
    #if BENCH_QWEN
    let isQwen = variant.hasPrefix("qwen3")
    #else
    let isQwen = false
    #endif
    if isQwen {
      #if BENCH_QWEN
      let modelId = variant == "qwen3-1.7b" ? Qwen3ASRModel.largeModelId : Qwen3ASRModel.defaultModelId
      let cache = (LocalSpeechStorage.overrideDirectory ?? FileManager.default.temporaryDirectory)
        .appendingPathComponent("qwen3/\(modelId)", isDirectory: true)
      let model = try await Qwen3ASRModel.fromPretrained(modelId: modelId, cacheDir: cache) { p, stage in
        FileHandle.standardError.write("\r\(stage) \(Int(p * 100))%   ".data(using: .utf8)!)
      }
      nonisolated(unsafe) let unsafeModel = model
      transcribe = { url, language in
        let samples = try LocalSpeechAudio.samples(from: url)
        var options = Qwen3DecodingOptions()
        options.language = language.map { $0 == "fa" ? "Persian" : "English" }
        return try unsafeModel.transcribeThrowing(audio: samples, sampleRate: 16000, options: options)
      }
      #else
      transcribe = { _, _ in "" }
      #endif
    } else {
      guard let bench = LocalSpeechBenchVariant(rawValue: variant) else {
        print("unknown variant \(variant)"); exit(2)
      }
      let runner = try await bench.prepare { p in
        FileHandle.standardError.write("\rpreparing \(Int(p * 100))%   ".data(using: .utf8)!)
      }
      transcribe = { url, language in try await runner.transcribe(fileURL: url, language: language) }
    }
    let prepareSeconds = seconds(clock.now - prepareStart)
    FileHandle.standardError.write("\n\(variant): ready in \(String(format: "%.1f", prepareSeconds))s\n".data(using: .utf8)!)

    var outputs: [Output] = []
    var firstRun = 0.0
    for (index, item) in items.enumerated() {
      let url = URL(fileURLWithPath: item.file)
      let audioSeconds = audioDuration(url)
      let start = clock.now
      var hyp = ""; var failure: String?
      do { hyp = try await transcribe(url, hint ? item.lang : nil) } catch { failure = String(describing: error) }
      let elapsed = seconds(clock.now - start)
      if index == 0 { firstRun = elapsed }
      outputs.append(.init(set: item.set, lang: item.lang, file: item.file, ref: item.ref, hyp: hyp,
                           seconds: elapsed, audioSeconds: audioSeconds, error: failure))
      FileHandle.standardError.write("\r\(index + 1)/\(items.count)   ".data(using: .utf8)!)
    }
    let report = Report(variant: variant, prepareSeconds: prepareSeconds, firstRunSeconds: firstRun,
                        peakRSSMB: peakRSSMB(), items: outputs)
    let encoder = JSONEncoder(); encoder.outputFormatting = [.prettyPrinted, .withoutEscapingSlashes]
    try encoder.encode(report).write(to: outURL)
    FileHandle.standardError.write("\nwrote \(outURL.path)\n".data(using: .utf8)!)
  }

  static func seconds(_ d: Duration) -> Double {
    Double(d.components.seconds) + Double(d.components.attoseconds) / 1e18
  }

  static func audioDuration(_ url: URL) -> Double {
    guard let samples = try? LocalSpeechAudio.samples(from: url) else { return 0 }
    return Double(samples.count) / LocalSpeechAudio.sampleRate
  }

  static func peakRSSMB() -> Double {
    var usage = rusage()
    getrusage(RUSAGE_SELF, &usage)
    return Double(usage.ru_maxrss) / 1_048_576 // bytes on Darwin
  }
}
