import InlineKit
import InlineProtocol
import SwiftUI

/// Where a sticker sheet opens, and where it can go from there.
public enum StickerSheetPage: Hashable, Sendable {
  /// The user's packs, to arrange, remove and add to.
  case packs
  /// One pack, by the slug in its link or by its ID.
  case pack(slug: String)
  case packID(Int64)
  /// Copy a pack from Telegram.
  case telegram(link: String = "")
  /// Make a pack, or change one the user made.
  case editor(packID: Int64?)
}

/// Everything about sticker packs that isn't picking a sticker.
public struct StickerSheet: View {
  @State private var path: [StickerSheetPage] = []
  private let first: StickerSheetPage
  private let send: ((InlineProtocol.Sticker) -> Void)?
  private let close: () -> Void

  /// `send` is given when the sheet opens from a chat the user can write in: a sticker in a pack can
  /// then be sent from here.
  public init(_ page: StickerSheetPage, send: ((InlineProtocol.Sticker) -> Void)? = nil, close: @escaping () -> Void) {
    first = page
    self.send = send
    self.close = close
  }

  public var body: some View {
    #if os(macOS)
    let current = path.last ?? first
    page(current)
      .id(path.count)
      .environment(\.stickerSheet, controls)
      .frame(width: 440, height: 540)
    #else
    NavigationStack(path: $path) {
      page(first)
        .navigationDestination(for: StickerSheetPage.self) { page($0) }
    }
    // Around the stack, so that the pages it opens get it too.
    .environment(\.stickerSheet, controls)
    #endif
  }

  private var controls: StickerSheetControls {
    StickerSheetControls(canGoBack: !path.isEmpty, back: { path.removeLast() }, close: close)
  }

  @ViewBuilder private func page(_ page: StickerSheetPage) -> some View {
    let sendAndClose = send.map { send in
      { (sticker: InlineProtocol.Sticker) in
        send(sticker)
        close()
      }
    }
    switch page {
    case .packs: StickerPackList(path: $path)
    case let .pack(slug): StickerPackPage(pack: .slug(slug), path: $path, send: sendAndClose, leave: leave)
    case let .packID(id): StickerPackPage(pack: .packID(id), path: $path, send: sendAndClose, leave: leave)
    case let .telegram(link): TelegramStickerPage(link: link, done: finish, cancel: leave)
    case let .editor(packID): StickerPackEditor(packID: packID, done: finish, cancel: leave)
    }
  }

  /// Goes back, or closes the sheet from the page it opened on.
  private func leave() {
    if path.isEmpty { close() } else { path.removeLast() }
  }

  /// Ends on the pack that was just made, changed or imported.
  private func finish(_ packID: Int64) {
    if !path.isEmpty { path.removeLast() }
    let isShown = switch path.last ?? first {
    case let .packID(id): id == packID
    // An edit opened from a pack's link goes back to that pack.
    case .pack: true
    default: false
    }
    if !isShown { path.append(.packID(packID)) }
  }
}

/// Runs a page's requests and keeps what went wrong for an alert.
@MainActor @Observable
final class StickerRequest {
  private var running = 0
  var isRunning: Bool { running > 0 }
  var error: String?
  /// False once the page is gone. What it started still finishes, but goes nowhere.
  @ObservationIgnored fileprivate(set) var isShown = false

  func run(_ work: @escaping @MainActor () async throws -> Void) {
    if !isRunning { runAlso(work) }
  }

  /// For changes someone can make faster than they are answered. Each of them counts.
  func runAlso(_ work: @escaping @MainActor () async throws -> Void) {
    running += 1
    Task {
      do { try await work() } catch is CancellationError {} catch { self.error = error.localizedDescription }
      running -= 1
    }
  }
}

extension View {
  func stickerRequest(_ request: StickerRequest) -> some View {
    alert(
      "Something went wrong",
      isPresented: Binding(get: { request.error != nil }, set: { if !$0 { request.error = nil } })
    ) {
      Button("OK") {}
    } message: {
      Text(request.error ?? "")
    }
    .onAppear { request.isShown = true }
    .onDisappear { request.isShown = false }
  }
}
