import Foundation
import InlineKit
import InlineProtocol

#if os(macOS)
import AppKit
#else
import UIKit
#endif

/// What became of something the user chose for a GIF.
public struct GifNotice: Equatable, Sendable {
  public var text: String
  public var isError: Bool

  public init(text: String, isError: Bool = false) {
    self.text = text
    self.isError = isError
  }
}

/// Something a menu offers for a GIF.
@MainActor
public struct GifAction {
  public var title: String
  public var symbol = ""
  /// A menu of its own, in place of doing something.
  public var choices: [GifAction] = []
  public var run: () async -> GifNotice? = { nil }
}

/// What menus offer for a GIF, in pickers and in messages, on every platform.
@MainActor
public enum GifActions {
  public static func actions(for gif: PickableGif) -> [GifAction] {
    switch gif {
    case let .inline(gif): [saving(gif, saved: GifStore.shared.saved.contains { $0.id == gif.id } ? gif : nil)]
    case let .klipy(gif): actions(for: gif.video)
    }
  }

  /// For a message's own animated video, or its video on another site.
  public static func actions(for message: InlineKit.Message, video: InlineKit.Video?) -> [GifAction] {
    if let remote = message.remoteVideo { return actions(for: remote) }
    guard ExperimentalFeatureFlags.gifsEnabled, video?.isAnimated == true, message.status != .sending, message.status != .failed, message.messageId > 0 else { return [] }
    if let saved = GifStore.shared.saved(videoID: message.videoId) { return [saving(saved, saved: saved)] }
    return [add { try await GifStore.shared.add(from: message) }]
  }

  private static func actions(for remote: RemoteVideo) -> [GifAction] {
    var actions: [GifAction] = []
    let isKlipys = remote.provider == KlipyPreferences.provider
    let config = GifStore.shared.config
    if let saved = GifStore.shared.saved(from: remote) {
      actions.append(saving(saved, saved: saved))
    } else if ExperimentalFeatureFlags.gifsEnabled, remote.isAnimated,
              // The server takes no copies while Inline doesn't offer KLIPY.
              !isKlipys || config.hasKlipyAppKey,
              remote.loadsByItself || RemoteMediaFiles.cached(remote.url) != nil {
      actions.append(add { try await GifStore.shared.add(from: remote) })
    }
    if let page = URL(string: remote.link), page.scheme == "https" {
      actions.append(GifAction(
        title: isKlipys ? String(localized: "Open on KLIPY") : String(localized: "Open Link"), symbol: "safari"
      ) {
        open(page)
        return nil
      })
      actions.append(GifAction(title: String(localized: "Copy Link"), symbol: "link") {
        copy(page)
        return nil
      })
    }
    if isKlipys, !remote.providerID.isEmpty, config.hasKlipyAppKey {
      let klipy = Klipy(key: config.klipyAppKey)
      actions.append(GifAction(
        title: String(localized: "Report to KLIPY"), symbol: "exclamationmark.bubble",
        choices: Klipy.ReportReason.allCases.map { reason in
          GifAction(title: reason.title) {
            do {
              try await klipy.report(remote.providerID, reason)
              return GifNotice(text: String(localized: "Reported to KLIPY"))
            } catch { return GifNotice(text: String(localized: "Couldn’t send the report. Please try again."), isError: true) }
          }
        }
      ))
    }
    return actions
  }

  private static func saving(_ gif: Gif, saved: Gif?) -> GifAction {
    guard let saved else { return add { try await GifStore.shared.add(gif) } }
    return GifAction(title: String(localized: "Remove from My GIFs"), symbol: "star.slash") {
      do {
        try await GifStore.shared.remove(saved.id)
        return nil
      } catch { return GifNotice(text: String(localized: "Couldn’t remove the GIF. Please try again."), isError: true) }
    }
  }

  private static func add(_ change: @escaping () async throws -> Void) -> GifAction {
    GifAction(title: String(localized: "Add to My GIFs"), symbol: "star") {
      do {
        try await change()
        return GifNotice(text: String(localized: "Added to My GIFs"))
      } catch { return GifNotice(text: String(localized: "Couldn’t save the GIF. Please try again."), isError: true) }
    }
  }

  private static func open(_ page: URL) {
    #if os(macOS)
    NSWorkspace.shared.open(page)
    #else
    UIApplication.shared.open(page)
    #endif
  }

  private static func copy(_ page: URL) {
    #if os(macOS)
    NSPasteboard.general.clearContents()
    NSPasteboard.general.setString(page.absoluteString, forType: .string)
    #else
    UIPasteboard.general.url = page
    #endif
  }
}

private extension Klipy.ReportReason {
  var title: String {
    switch self {
    case .nudity: String(localized: "Nudity")
    case .violence: String(localized: "Violence")
    case .hateSpeech: String(localized: "Hate Speech")
    case .harassment: String(localized: "Harassment")
    case .copyright: String(localized: "Copyright")
    case .illegal: String(localized: "Illegal Content")
    case .other: String(localized: "Something Else")
    }
  }
}
