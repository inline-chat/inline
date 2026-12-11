import Foundation

/// What turns a dictation into text: Inline's server, or a model on this device. The one place that knows every
/// engine's name, size, languages and lifecycle; the composer only picks one and asks it for text.
///
/// Measured December 2026 (`secret-sauce/.context/2026-12-08-local-voice-transcription-models.md`, WER %):
/// Inline Cloud 3.6 English / 5.9 Persian in ~0.9 s; Cohere Nano 4.4 English (2.1 on chat), no Persian, 0.2 s;
/// tinyasr 8.6 English / 7.8 Persian in 0.1–0.25 s. Cloud stays the default; the rest are for privacy and speed.
public enum DictationEngine: String, CaseIterable, Sendable, Identifiable {
  case cloud
  /// Cohere Transcribe 2.0 Nano on the Neural Engine via FluidAudio. Best on-device English; 14 languages.
  case cohere
  /// NVIDIA Parakeet TDT 0.6B v3 via FluidAudio. Fastest; English and 24 European languages.
  case parakeet
  /// Telegram's tinyasr: ~32 MB packs for each of the user's languages, tinylid picks one per recording.
  case tinyasr
  /// Whisper large-v3-turbo via WhisperKit. Retired: slower and less accurate than the others for every language
  /// we measured, but a saved choice keeps working and stays listed while selected.
  case whisper
  /// Apple SpeechAnalyzer (macOS 26+). Retired for weak accuracy, kept the same way as Whisper.
  case apple

  public static let `default`: Self = .cloud
  private static let preferenceKey = "compose.dictationEngine"

  public var id: String { rawValue }

  /// The user's choice. Only an unknown value or an engine this OS can't run falls back to the default; a retired
  /// engine the user picked stays picked.
  public static var selected: Self {
    get {
      let stored = Self(rawValue: UserDefaults.standard.string(forKey: preferenceKey) ?? "") ?? .default
      return stored.isSupportedOnThisSystem ? stored : .default
    }
    set { UserDefaults.standard.set(newValue.rawValue, forKey: preferenceKey) }
  }

  /// Menu order: what we offer, plus a retired engine the user still has selected.
  public static var available: [Self] {
    let selected = selected
    return allCases.filter { $0.isSupportedOnThisSystem && ($0.isOffered || $0 == selected) }
  }

  public var isLocal: Bool { self != .cloud }

  private var isOffered: Bool {
    switch self {
    case .cloud, .cohere, .parakeet, .tinyasr: true
    case .whisper, .apple: false
    }
  }

  var isSupportedOnThisSystem: Bool {
    guard self == .apple else { return true }
    if #available(macOS 26, iOS 26, *) { return true }
    return false
  }

  public var title: String {
    switch self {
    case .cloud: "Inline Cloud"
    case .cohere: "Cohere Nano"
    case .parakeet: "Parakeet v3"
    case .tinyasr: "Telegram tinyasr"
    case .whisper: "Whisper Turbo"
    case .apple: "Apple"
    }
  }

  public var detail: String {
    switch self {
    case .cloud: "Most accurate, every language. Sends audio to Inline."
    case .cohere: "Best on-device English. 14 languages."
    case .parakeet: "Fastest. English and 24 European languages."
    case .tinyasr: "\(TinyASRLanguages.current.names). Tiny and instant."
    case .whisper: "99 languages. Slow first load."
    case .apple: "Built into macOS. No Persian."
    }
  }

  /// One-time download in bytes; nil when there is none.
  public var downloadSize: Int64? {
    switch self {
    case .cloud, .apple: nil
    case .parakeet: 460_000_000
    case .whisper: 600_000_000
    case .cohere: 530_000_000
    case .tinyasr: TinyASRLanguages.current.downloadSize
    }
  }

  /// "530 MB".
  public var downloadSizeText: String? {
    downloadSize.map { ByteCountFormatter.string(fromByteCount: $0, countStyle: .file) }
  }

  /// The size to show while the model isn't on disk yet; nil after (or for engines with no download). A cheap
  /// file check, fine for building a menu.
  public var pendingDownloadSizeText: String? {
    guard let text = downloadSizeText else { return nil }
    switch self {
    case .tinyasr:
      return TinyASREngine.hasFiles(for: .current) ? nil : text
    default:
      let directory = LocalSpeechStorage.directory(for: self)
      let contents = (try? FileManager.default.contentsOfDirectory(atPath: directory.path)) ?? []
      return contents.isEmpty ? text : nil
    }
  }

  /// True when dictation can start without a download.
  public func isDownloaded() async -> Bool {
    guard isLocal else { return true }
    return await LocalSpeechRuntime.shared.isInstalled(self)
  }

  /// Starts the download (and load) in the background, e.g. right after the user picks this engine, so the first
  /// dictation doesn't wait. A dictation that starts meanwhile joins it and shows its progress.
  public func download() {
    guard isLocal else { return }
    Task.detached(priority: .utility) { try? await LocalSpeechRuntime.shared.prepare(self) }
  }

  /// Warms the model when dictation starts so the load overlaps with speaking. Skips models that still need a
  /// download: that happens visibly once the user asks for text.
  public func prewarmIfDownloaded() {
    guard isLocal else { return }
    Task.detached(priority: .utility) {
      guard await LocalSpeechRuntime.shared.isInstalled(self) else { return }
      try? await LocalSpeechRuntime.shared.prepare(self)
    }
  }

  /// Downloads (first use only), loads and runs the on-device model on a finished recording. `progress` gets the
  /// download fraction while weights are fetched, off the main actor.
  public func transcribeLocally(
    fileURL: URL,
    progress: @escaping @Sendable (Double) -> Void = { _ in }
  ) async throws -> String {
    precondition(isLocal, "cloud dictation goes through DraftVoiceTranscription")
    return try await LocalSpeechRuntime.shared.transcribe(fileURL: fileURL, engine: self, progress: progress)
  }

  public func removeDownload() async throws {
    guard isLocal else { return }
    try await LocalSpeechRuntime.shared.removeDownload(self)
  }

  func makeEngine() -> any LocalSpeechEngine {
    switch self {
    case .cloud: preconditionFailure("cloud has no on-device engine")
    case .apple: AppleSpeechEngine()
    case .parakeet: ParakeetEngine()
    case .whisper: WhisperEngine()
    case .cohere: CohereEngine()
    case .tinyasr: TinyASREngine()
    }
  }
}
