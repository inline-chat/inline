import Foundation

protocol LocalSpeechEngine: AnyObject, Sendable {
  var model: DictationEngine { get }
  /// True when transcription can start without a download.
  func isInstalled() async -> Bool
  /// Downloads (if needed) and loads the model.
  func prepare(progress: @escaping @Sendable (Double) -> Void) async throws
  /// `language` is an ISO 639-1 hint ("en", "fa"); nil lets the model detect it where it can.
  func transcribe(fileURL: URL, language: String?) async throws -> String
  func unload() async
}

/// Where downloaded weights live: Application Support/SpeechModels/<engine>. Benches can override it.
public enum LocalSpeechStorage {
  nonisolated(unsafe) public static var overrideDirectory: URL?

  public static var directory: URL {
    if let overrideDirectory { return overrideDirectory }
    let base = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
    return base.appendingPathComponent("SpeechModels", isDirectory: true)
  }

  static func directory(for model: DictationEngine) -> URL {
    directory.appendingPathComponent(model.rawValue, isDirectory: true)
  }
}

/// Runs dictation through one on-device model at a time. Keeps the last model warm for a few minutes so
/// back-to-back dictations skip the load, then drops it to give the memory back.
actor LocalSpeechRuntime {
  static let shared = LocalSpeechRuntime()

  public static let idleUnloadDelay: Duration = .seconds(180)

  private var engine: (any LocalSpeechEngine)?
  private var idleUnload: Task<Void, Never>?
  /// One load per model at a time: a prewarm at dictation start and the transcribe that follows share it.
  private var loading: (model: DictationEngine, task: Task<Void, any Error>)?
  /// Latest caller's progress; a transcribe that joins a running download still sees it move.
  private var progressSink: (@Sendable (Double) -> Void)?


  func isInstalled(_ model: DictationEngine) async -> Bool {
    guard model.isLocal, model.isSupportedOnThisSystem else { return false }
    return await engine(for: model).isInstalled()
  }

  /// Downloads and loads `model`. `progress` reports 0...1 and is called off the main actor.
  func prepare(_ model: DictationEngine, progress: @escaping @Sendable (Double) -> Void = { _ in }) async throws {
    guard model.isLocal, model.isSupportedOnThisSystem else { throw LocalSpeechError.unsupportedSystem }
    let engine = await engine(for: model)
    try await ensureLoaded(engine, progress: progress)
    scheduleIdleUnload()
  }

  func transcribe(
    fileURL: URL,
    engine model: DictationEngine,
    language: String? = nil,
    progress: @escaping @Sendable (Double) -> Void = { _ in }
  ) async throws -> String {
    guard model.isLocal, model.isSupportedOnThisSystem else { throw LocalSpeechError.unsupportedSystem }
    idleUnload?.cancel()
    let engine = await engine(for: model)
    defer { scheduleIdleUnload() }
    try await ensureLoaded(engine, progress: progress)
    let text = try await engine.transcribe(fileURL: fileURL, language: language)
      .trimmingCharacters(in: .whitespacesAndNewlines)
    try Task.checkCancellation()
    guard !text.isEmpty else { throw LocalSpeechError.emptyTranscript }
    return text
  }

  /// Removes downloaded weights for `model`. Apple's assets belong to the OS and stay.
  func removeDownload(_ model: DictationEngine) async throws {
    if engine?.model == model {
      await engine?.unload()
      engine = nil
    }
    let directory = LocalSpeechStorage.directory(for: model)
    if model != .apple, FileManager.default.fileExists(atPath: directory.path) {
      try FileManager.default.removeItem(at: directory)
    }
  }

  func unload() async {
    idleUnload?.cancel()
    await engine?.unload()
    engine = nil
  }

  private func ensureLoaded(
    _ engine: any LocalSpeechEngine,
    progress: @escaping @Sendable (Double) -> Void
  ) async throws {
    progressSink = progress
    if let loading, loading.model == engine.model {
      try await loading.task.value
      return
    }
    let report: @Sendable (Double) -> Void = { [weak self] fraction in
      guard let self else { return }
      Task { await self.reportProgress(fraction) }
    }
    let task = Task { try await engine.prepare(progress: report) }
    loading = (engine.model, task)
    defer {
      if loading?.task == task { loading = nil }
    }
    try await task.value
  }

  private func reportProgress(_ fraction: Double) {
    progressSink?(fraction)
  }

  private func engine(for model: DictationEngine) async -> any LocalSpeechEngine {
    if let engine, engine.model == model { return engine }
    await engine?.unload()
    let created = model.makeEngine()
    engine = created
    return created
  }

  private func scheduleIdleUnload() {
    idleUnload?.cancel()
    idleUnload = Task { [weak self] in
      try? await Task.sleep(for: Self.idleUnloadDelay)
      guard !Task.isCancelled else { return }
      await self?.unload()
    }
  }
}

/// Model variants the bench compares beyond what the app exposes.
public enum LocalSpeechBenchVariant: String, CaseIterable, Sendable {
  case apple
  case parakeetV3 = "parakeet-v3"
  case parakeetUltra = "parakeet-ultra"
  case parakeetV2 = "parakeet-v2"
  case whisperTurbo = "whisper-turbo"
  case cohereNano = "cohere-nano"
  case cohereNanoVerbatim = "cohere-nano-verbatim"
  case cohere2 = "cohere-2"
  /// English and Persian, routed by tinylid.
  case tinyasrEnFa = "tinyasr-en-fa"
  /// English, Russian and Ukrainian, routed by tinylid.
  case tinyasrEnRuUk = "tinyasr-en-ru-uk"

  public func prepare(progress: @escaping @Sendable (Double) -> Void) async throws -> LocalSpeechBenchRunner {
    let engine: any LocalSpeechEngine = switch self {
    case .apple: AppleSpeechEngine()
    case .parakeetV3: ParakeetEngine(version: .v3)
    case .parakeetUltra: ParakeetEngine(version: .ultra)
    case .parakeetV2: ParakeetEngine(version: .v2)
    case .whisperTurbo: WhisperEngine()
    case .cohereNano: CohereEngine(transcriptMode: .clean)
    case .cohereNanoVerbatim: CohereEngine(transcriptMode: .verbatim)
    case .cohere2: CohereEngine(checkpoint: .transcribe2)
    case .tinyasrEnFa: TinyASREngine(languages: TinyASRLanguages(codes: ["en", "fa"]))
    case .tinyasrEnRuUk: TinyASREngine(languages: TinyASRLanguages(codes: ["en", "ru", "uk"]))
    }
    try await engine.prepare(progress: progress)
    return LocalSpeechBenchRunner(engine: engine)
  }
}

public struct LocalSpeechBenchRunner: Sendable {
  let engine: any LocalSpeechEngine

  public func transcribe(fileURL: URL, language: String?) async throws -> String {
    try await engine.transcribe(fileURL: fileURL, language: language)
  }

  public func unload() async { await engine.unload() }
}
