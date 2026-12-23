import AppKit
import InlineKit
import InlineProtocol
import InlineStickers
import SwiftUI

@MainActor
public enum StickerSheetPresenter {
  /// Opens sticker packs over a window. `send` is given where a sticker can be sent.
  public static func present(
    _ page: StickerSheetPage, over window: NSWindow?, send: ((InlineProtocol.Sticker) -> Void)? = nil
  ) {
    guard ExperimentalFeatureFlags.stickersEnabled,
          let parent = (window ?? NSApp.mainWindow)?.contentViewController
    else { return }
    // A link opened from the sheet replaces it.
    for shown in parent.presentedViewControllers ?? [] where shown is Controller { parent.dismiss(shown) }
    let controller = Controller(rootView: AnyView(EmptyView()))
    controller.rootView = AnyView(StickerSheet(page, send: send) { [weak controller] in
      guard let controller else { return }
      controller.presentingViewController?.dismiss(controller)
    })
    controller.sizingOptions = .preferredContentSize
    parent.presentAsSheet(controller)
  }

  private final class Controller: NSHostingController<AnyView> {}
}
