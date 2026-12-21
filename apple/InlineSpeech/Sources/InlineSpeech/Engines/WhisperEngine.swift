import Foundation
import WhisperKit

/// Whisper large-v3-turbo (OpenAI, Sep 2024 checkpoint), 4-bit-ish palettized CoreML from Argmax.
final class WhisperEngine: LocalSpeechEngine, @unchecked Sendable {
  let model: DictationEngine = .whisper
  static let variant = "openai_whisper-large-v3-v20240930_626MB"
  static let repo = "argmaxinc/whisperkit-coreml"

  private let lock = NSLock()
  private var pipe: WhisperKit?

  private var downloadBase: URL { LocalSpeechStorage.directory(for: .whisper) }

  /// HubApi lays files out as `<base>/models/<repo>/<variant>`.
  private var modelFolder: URL {
    downloadBase.appendingPathComponent("models/\(Self.repo)/\(Self.variant)", isDirectory: true)
  }

  func isInstalled() async -> Bool {
    FileManager.default.fileExists(atPath: modelFolder.appendingPathComponent("AudioEncoder.mlmodelc").path)
  }

  func prepare(progress: @escaping @Sendable (Double) -> Void) async throws {
    if lock.withLock({ pipe }) != nil { return progress(1) }
    let folder: URL
    if await isInstalled() {
      folder = modelFolder
    } else {
      folder = try await WhisperKit.download(
        variant: Self.variant,
        downloadBase: downloadBase,
        from: Self.repo,
        progressCallback: { progress(0.95 * $0.fractionCompleted) }
      )
    }
    let config = WhisperKitConfig(
      modelFolder: folder.path,
      verbose: false,
      prewarm: false,
      load: true,
      download: false
    )
    let loaded = try await WhisperKit(config)
    lock.withLock { pipe = loaded }
    progress(1)
  }

  func transcribe(fileURL: URL, language: String?) async throws -> String {
    try await prepare(progress: { _ in })
    guard let pipe = lock.withLock({ pipe }) else { throw LocalSpeechError.modelUnavailable("Whisper did not load") }
    let samples = try LocalSpeechAudio.samples(from: fileURL)
    let options = DecodingOptions(
      task: .transcribe,
      language: language,
      temperatureFallbackCount: 3,
      usePrefillPrompt: language != nil,
      detectLanguage: language == nil,
      skipSpecialTokens: true,
      withoutTimestamps: true,
      chunkingStrategy: .vad
    )
    let results = try await pipe.transcribe(audioArray: samples, decodeOptions: options)
    return results.map(\.text).joined(separator: " ")
  }

  func unload() async {
    let current = lock.withLock { () -> WhisperKit? in
      defer { pipe = nil }
      return pipe
    }
    await current?.unloadModels()
  }
}
