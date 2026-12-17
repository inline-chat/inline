#if SPARKLE
import Foundation

enum AutoUpdateChannel: String, CaseIterable, Identifiable {
  case beta
  case tip

  var id: String { rawValue }

  var title: String {
    switch self {
    case .beta:
      String(localized: "Beta")
    case .tip:
      String(localized: "Tip")
    }
  }
}

enum AutoUpdateMode: String, CaseIterable, Identifiable {
  case off
  case check
  case download

  var id: String { rawValue }

  var title: String {
    switch self {
    case .off:
      String(localized: "Off")
    case .check:
      String(localized: "Check Automatically")
    case .download:
      String(localized: "Download Automatically")
    }
  }
}

struct SoftwareUpdateInfo: Equatable {
  let version: String
  let build: String?
  let contentLength: Int64?
  let informationURL: URL?

  var isInformational: Bool { informationURL != nil }

  var versionLine: String {
    if let build, !build.isEmpty, build != version {
      return String(localized: "Version \(version) (\(build))")
    }
    return String(localized: "Version \(version)")
  }
}

enum SoftwareUpdatePhase: Equatable {
  case idle
  case checking
  case updateAvailable(SoftwareUpdateInfo)
  case downloading(info: SoftwareUpdateInfo?, receivedBytes: Int64?, expectedBytes: Int64?)
  case extracting(info: SoftwareUpdateInfo?, progress: Double?)
  case readyToInstall(SoftwareUpdateInfo)
  case installing(SoftwareUpdateInfo?)
  case upToDate
  case failed(message: String)

  var statusText: String {
    switch self {
    case .idle:
      String(localized: "Ready")
    case .checking:
      String(localized: "Checking for updates")
    case .updateAvailable:
      String(localized: "Update available")
    case .downloading:
      String(localized: "Downloading update")
    case .extracting:
      String(localized: "Preparing update")
    case .readyToInstall:
      String(localized: "Downloaded and ready to install")
    case .installing:
      String(localized: "Installing update")
    case .upToDate:
      String(localized: "You're up to date")
    case .failed:
      String(localized: "Update failed")
    }
  }

  var menuTitle: String {
    switch self {
    case .idle, .upToDate:
      return String(localized: "Check for Updates…")
    case .checking:
      return String(localized: "Checking for Updates…")
    case let .updateAvailable(info):
      return String(localized: "Update \(info.version) Available…")
    case let .downloading(_, receivedBytes, expectedBytes):
      if let receivedBytes, let expectedBytes, expectedBytes > 0 {
        let progress = min(100, max(0, Int(Double(receivedBytes) / Double(expectedBytes) * 100)))
        return String(localized: "Downloading Update… \(progress)%")
      }
      return String(localized: "Downloading Update…")
    case .extracting:
      return String(localized: "Preparing Update…")
    case .readyToInstall:
      return String(localized: "Restart to Update…")
    case .installing:
      return String(localized: "Installing Update…")
    case .failed:
      return String(localized: "Retry Update Check…")
    }
  }

  var info: SoftwareUpdateInfo? {
    switch self {
    case let .updateAvailable(info), let .readyToInstall(info):
      info
    case let .downloading(info, _, _), let .extracting(info, _), let .installing(info):
      info
    case .idle, .checking, .upToDate, .failed:
      nil
    }
  }

  var isBusy: Bool {
    switch self {
    case .checking, .downloading, .extracting, .installing:
      true
    case .idle, .updateAvailable, .readyToInstall, .upToDate, .failed:
      false
    }
  }
}

#if DEBUG || DEBUG_BUILD
enum DebugSoftwareUpdatePreview: String, CaseIterable, Identifiable {
  case checking
  case updateAvailable
  case informationalUpdate
  case downloading
  case preparing
  case readyToInstall
  case installing
  case upToDate
  case failed

  var id: String { rawValue }

  var title: String {
    switch self {
    case .checking:
      String(localized: "Checking")
    case .updateAvailable:
      String(localized: "Update Available")
    case .informationalUpdate:
      String(localized: "Informational Update")
    case .downloading:
      String(localized: "Downloading")
    case .preparing:
      String(localized: "Preparing")
    case .readyToInstall:
      String(localized: "Ready to Install")
    case .installing:
      String(localized: "Installing")
    case .upToDate:
      String(localized: "Up to Date")
    case .failed:
      String(localized: "Error")
    }
  }

  var phase: SoftwareUpdatePhase {
    let info = SoftwareUpdateInfo(
      version: "1.12.0",
      build: "1120",
      contentLength: 28_400_000,
      informationURL: nil
    )

    return switch self {
    case .checking:
      .checking
    case .updateAvailable:
      .updateAvailable(info)
    case .informationalUpdate:
      .updateAvailable(
        SoftwareUpdateInfo(
          version: "1.12.0",
          build: "1120",
          contentLength: nil,
          informationURL: URL(string: "https://inline.chat")
        )
      )
    case .downloading:
      .downloading(info: info, receivedBytes: 17_600_000, expectedBytes: info.contentLength)
    case .preparing:
      .extracting(info: info, progress: 0.72)
    case .readyToInstall:
      .readyToInstall(info)
    case .installing:
      .installing(info)
    case .upToDate:
      .upToDate
    case .failed:
      .failed(message: String(localized: "Inline couldn’t connect to the update server. Check your internet connection and try again."))
    }
  }
}
#endif
#endif
