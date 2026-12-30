import AppKit
import InlineTheme

/// The chat background from Settings, on the current theme. Only bubbles have one: minimal messages put their text right
/// on the chat, where symbols and photos would run through it.
public enum ChatBackgroundPreference {
  static let renderStyleKey = "messageRenderStyle"

  public static var isOn: Bool { ThemeColorCache.hasChatBackground }

  static func storedIsOn(in defaults: UserDefaults = .standard) -> Bool {
    // Reading the stored string first keeps the usual case, no background, free of any decoding.
    guard defaults.string(forKey: ChatBackgroundOptions.defaultsKey) != nil,
          defaults.string(forKey: renderStyleKey) != "minimal"
    else { return false }
    return ChatBackgroundOptions.stored(in: defaults).isOn
  }

  /// `canvas` is the surface the chat stands on; nil when the chat is plain.
  public static func look(canvas: NSColor, appearance: NSAppearance) -> ChatBackgroundLook? {
    guard isOn else { return nil }
    return look(ChatBackgroundOptions.stored(), canvas: canvas, appearance: appearance)
  }

  public static func look(
    _ options: ChatBackgroundOptions, canvas: NSColor, appearance: NSAppearance
  ) -> ChatBackgroundLook? {
    options.look(
      canvas: ThemeColorValue(nsColor: canvas, appearance: appearance),
      accent: ThemeColorValue(nsColor: Theme.accentColor, appearance: appearance),
      variant: ThemeAppearanceVariant(appearance: appearance)
    )
  }

  /// `canvas`, or the background's own color at that end of the chat: for fades and bars over it.
  public static func edgeColor(_ edge: VerticalEdge, canvas: NSColor) -> NSColor {
    guard isOn else { return canvas }
    return NSColor(name: nil) { appearance in
      guard let look = look(canvas: canvas, appearance: appearance) else { return canvas }
      return (edge == .top ? look.topColor : look.bottomColor).nsColor
    }
  }

  public enum VerticalEdge { case top, bottom }
}
