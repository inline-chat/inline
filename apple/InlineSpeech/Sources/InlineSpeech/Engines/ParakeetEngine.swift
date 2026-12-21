import FluidAudio
import Foundation

/// NVIDIA Parakeet TDT 0.6B (v3 family) on the Neural Engine via FluidAudio.
final class ParakeetEngine: LocalSpeechEngine, @unchecked Sendable {
  let model: DictationEngine = .parakeet
  let version: AsrModelVersion

  private let lock = NSLock()
  private var manager: AsrManager?

  init(version: AsrModelVersion = .v3) {
    self.version = version
  }

  /// FluidAudio stores a version's repo next to the directory it is given
  /// (`<parent>/parakeet-tdt-0.6b-v3-coreml`), so hand it a child of our folder.
  private var directory: URL {
    LocalSpeechStorage.directory(for: .parakeet).appendingPathComponent("asr", isDirectory: true)
  }

  func isInstalled() async -> Bool {
    AsrModels.modelsExist(at: directory, version: version)
  }

  func prepare(progress: @escaping @Sendable (Double) -> Void) async throws {
    if lock.withLock({ manager }) != nil { return progress(1) }
    // Only a real download moves the bar; CoreML compile of cached weights reports progress too.
    let reportsProgress = await !isInstalled()
    let models = try await AsrModels.downloadAndLoad(
      to: directory,
      version: version,
      progressHandler: { update in
        guard reportsProgress, case .downloading = update.phase else { return }
        progress(0.95 * update.fractionCompleted)
      }
    )
    let loaded = AsrManager(config: .default)
    try await loaded.loadModels(models)
    lock.withLock { manager = loaded }
    progress(1)
  }

  func transcribe(fileURL: URL, language _: String?) async throws -> String {
    try await prepare(progress: { _ in })
    guard let manager = lock.withLock({ manager }) else {
      throw LocalSpeechError.modelUnavailable("Parakeet did not load")
    }
    let samples = try LocalSpeechAudio.samples(from: fileURL)
    var state = TdtDecoderState.make(decoderLayers: version.decoderLayers)
    let result = try await manager.transcribe(samples, decoderState: &state)
    return result.text
  }

  func unload() async {
    let current = lock.withLock { () -> AsrManager? in
      defer { manager = nil }
      return manager
    }
    await current?.cleanup()
  }
}
