import InlineKit
import InlineProtocol
import StickerMedia
import SwiftUI

public extension StickerAsset {
  /// A sticker's file, from this device or fetched. A kind this version doesn't know shows its still picture.
  init?(_ sticker: InlineProtocol.Sticker, priority: NativeDownloadPriority = .visible) {
    // A pack without stickers has an empty cover.
    guard sticker.id != 0 else { return nil }
    let format = StickerFileFormat(sticker.format)
    self.init(id: sticker.id, format: format ?? .still) {
      try await StickerFiles.data(for: sticker, still: format == nil, priority: priority)
    }
  }

  /// A file that isn't a sticker yet.
  init?(_ file: StickerImportFile) {
    guard let format = StickerFileFormat(file.format) else { return nil }
    // Real stickers have positive IDs.
    self.init(id: -Int64(file.id.hashValue.magnitude >> 1) - 1, format: format) { file.data }
  }
}

extension StickerFileFormat {
  /// Nil for a kind this version doesn't know.
  init?(_ format: InlineProtocol.StickerFormat) {
    switch format {
    case .still: self = .still
    case .animatedWebp: self = .animatedWebP
    case .lottie: self = .lottie
    case .webm: self = .webM
    default: return nil
    }
  }
}

public extension InlineProtocol.Sticker {
  /// The size it takes inside a box, in points. Small stickers are not enlarged past their pixels.
  func fitted(in side: CGFloat) -> CGSize {
    guard w > 0, h > 0 else { return CGSize(width: side, height: side) }
    let scale = min(side / CGFloat(max(w, h)), 1)
    return CGSize(width: (CGFloat(w) * scale).rounded(), height: (CGFloat(h) * scale).rounded())
  }

  /// What a screen reader says.
  var spokenName: String {
    emojis.first.map { String(localized: "Sticker, \($0)") } ?? String(localized: "Sticker")
  }
}

/// A sticker in SwiftUI.
struct StickerImage {
  let asset: StickerAsset?
  var plays = true

  init(_ sticker: InlineProtocol.Sticker?, plays: Bool = true) {
    asset = sticker.flatMap { StickerAsset($0) }
    self.plays = plays
  }

  init(_ file: StickerImportFile) { asset = StickerAsset(file) }

  @MainActor private func update(_ view: StickerView) {
    view.playsWhenVisible = plays
    view.show(asset)
  }
}

#if os(macOS)
extension StickerImage: NSViewRepresentable {
  func makeNSView(context _: Context) -> StickerView { StickerView(frame: .zero) }
  func updateNSView(_ view: StickerView, context _: Context) { update(view) }
}
#else
extension StickerImage: UIViewRepresentable {
  func makeUIView(context _: Context) -> StickerView { StickerView(frame: .zero) }
  func updateUIView(_ view: StickerView, context _: Context) { update(view) }
}
#endif
