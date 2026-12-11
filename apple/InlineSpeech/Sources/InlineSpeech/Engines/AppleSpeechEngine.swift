import AVFoundation
import Foundation
import Speech

/// Apple's built-in SpeechAnalyzer / SpeechTranscriber (macOS 26+). No download inside Inline; the OS
/// fetches and shares the language asset.
final class AppleSpeechEngine: LocalSpeechEngine {
  let model: DictationEngine = .apple

  func isInstalled() async -> Bool {
    guard #available(macOS 26, iOS 26, *) else { return false }
    guard let locale = await Self.locale(for: nil) else { return false }
    return await SpeechTranscriber.installedLocales.contains { $0.identifier(.bcp47) == locale.identifier(.bcp47) }
  }

  func prepare(progress: @escaping @Sendable (Double) -> Void) async throws {
    guard #available(macOS 26, iOS 26, *) else { throw LocalSpeechError.unsupportedSystem }
    guard let locale = await Self.locale(for: nil) else { throw LocalSpeechError.unsupportedLanguage(Locale.current.identifier) }
    try await Self.ensureAssets(for: SpeechTranscriber(locale: locale, preset: .transcription), progress: progress)
  }

  func transcribe(fileURL: URL, language: String?) async throws -> String {
    guard #available(macOS 26, iOS 26, *) else { throw LocalSpeechError.unsupportedSystem }
    guard let locale = await Self.locale(for: language) else {
      throw LocalSpeechError.unsupportedLanguage(language ?? Locale.current.identifier)
    }
    let transcriber = SpeechTranscriber(locale: locale, preset: .transcription)
    try await Self.ensureAssets(for: transcriber, progress: { _ in })

    let file = try AVAudioFile(forReading: fileURL)
    let analyzer = SpeechAnalyzer(modules: [transcriber])
    async let collected: String = transcriber.results.reduce(into: "") { text, result in
      text += String(result.text.characters)
    }
    if let end = try await analyzer.analyzeSequence(from: file) {
      try await analyzer.finalizeAndFinish(through: end)
    } else {
      await analyzer.cancelAndFinishNow()
    }
    return try await collected
  }

  func unload() async {}

  @available(macOS 26, iOS 26, *)
  private static func ensureAssets(
    for transcriber: SpeechTranscriber,
    progress: @escaping @Sendable (Double) -> Void
  ) async throws {
    guard let request = try await AssetInventory.assetInstallationRequest(supporting: [transcriber]) else {
      progress(1)
      return
    }
    let observation = request.progress.observe(\.fractionCompleted) { value, _ in progress(value.fractionCompleted) }
    defer { observation.invalidate() }
    try await request.downloadAndInstall()
    progress(1)
  }

  /// SpeechTranscriber has no language detection: pick the caller's hint, else the user's first supported
  /// preferred language, else English.
  static func locale(for language: String?) async -> Locale? {
    guard #available(macOS 26, iOS 26, *) else { return nil }
    let candidates = ([language].compactMap { $0 } + Locale.preferredLanguages + ["en-US"]).map(Locale.init(identifier:))
    for candidate in candidates {
      if let supported = await SpeechTranscriber.supportedLocale(equivalentTo: candidate) { return supported }
    }
    return nil
  }
}
