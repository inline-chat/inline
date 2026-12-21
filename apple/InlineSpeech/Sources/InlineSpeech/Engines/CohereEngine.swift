import FluidAudio
import Foundation

/// Cohere Transcribe 2.0 (Apache-2.0, Dec 7 2026) via FluidAudio on the Neural Engine. Nano (450M): INT8 encoder +
/// FP16 decoder, ~530 MB. Full (2B): FP16 only, ~4 GB. 14 languages with detection; "clean" mode drops fillers and
/// false starts, which suits dictation.
final class CohereEngine: LocalSpeechEngine, @unchecked Sendable {
  let model: DictationEngine = .cohere
  let transcriptMode: CohereAsrConfig.TranscriptMode
  let checkpoint: CohereAsrConfig.Model

  private let lock = NSLock()
  private var loaded: CoherePipeline.LoadedModels?
  private let pipeline = CoherePipeline()

  init(checkpoint: CohereAsrConfig.Model = .transcribe2Nano, transcriptMode: CohereAsrConfig.TranscriptMode = .clean) {
    self.checkpoint = checkpoint
    self.transcriptMode = transcriptMode
  }

  /// One folder per checkpoint: their repos ship the same file names.
  private var directory: URL {
    LocalSpeechStorage.directory(for: .cohere).appendingPathComponent(checkpoint.rawValue, isDirectory: true)
  }

  /// `ModelHub` nests the files under the repo's folder name; find them instead of hard-coding that layout.
  private func modelDirectory() -> URL? {
    guard let files = FileManager.default.enumerator(at: directory, includingPropertiesForKeys: nil) else { return nil }
    for case let url as URL in files where url.lastPathComponent == "vocab.json" {
      let folder = url.deletingLastPathComponent()
      let fm = FileManager.default
      if fm.fileExists(atPath: folder.appendingPathComponent("cohere_encoder.mlmodelc").path),
         fm.fileExists(atPath: folder.appendingPathComponent("cohere_decoder_cache_external_v3.mlmodelc").path)
      {
        return folder
      }
    }
    return nil
  }

  func isInstalled() async -> Bool { modelDirectory() != nil }

  func prepare(progress: @escaping @Sendable (Double) -> Void) async throws {
    if lock.withLock({ loaded }) != nil { return progress(1) }
    if modelDirectory() == nil {
      try await ModelHub.download(
        checkpoint.repo,
        to: directory,
        progressHandler: { update in
          guard case .downloading = update.phase else { return }
          progress(0.95 * update.fractionCompleted)
        }
      )
    }
    guard let folder = modelDirectory() else {
      throw LocalSpeechError.modelUnavailable("Cohere Transcribe files are incomplete")
    }
    let models = try await CoherePipeline.loadModels(
      encoderDir: folder,
      decoderDir: folder,
      vocabDir: folder,
      model: checkpoint
    )
    lock.withLock { loaded = models }
    progress(1)
  }

  func transcribe(fileURL: URL, language: String?) async throws -> String {
    try await prepare(progress: { _ in })
    guard let models = lock.withLock({ loaded }) else {
      throw LocalSpeechError.modelUnavailable("Cohere Transcribe did not load")
    }
    let samples = try LocalSpeechAudio.samples(from: fileURL)
    let result = try await pipeline.transcribeLong(
      audio: samples,
      models: models,
      language: language.flatMap(CohereAsrConfig.Language.init(rawValue:)),
      transcriptMode: transcriptMode
    )
    return result.text
  }

  func unload() async {
    lock.withLock { loaded = nil }
  }
}
