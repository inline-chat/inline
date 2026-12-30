import InlineTheme
import SwiftUI
import UIKit

protocol ThemeConfig {
  var backgroundColor: UIColor { get }
  var accent: UIColor { get }

  var bubbleBackground: UIColor { get }
  var incomingBubbleBackground: UIColor { get }
  var failedBubbleBackground: UIColor { get }

  // only for incoming messages for now
  var primaryTextColor: UIColor? { get }
  var secondaryTextColor: UIColor? { get }

  var reactionOutgoingPrimary: UIColor? { get }
  var reactionOutgoingSecoundry: UIColor? { get }

  var reactionIncomingPrimary: UIColor? { get }
  var reactionIncomingSecoundry: UIColor? { get }

  var documentIconBackground: UIColor? { get }

  // New Catppuccin Mocha colors for comprehensive theming
  var listRowBackground: UIColor? { get }
  var listSeparatorColor: UIColor? { get }
  var navigationBarBackground: UIColor? { get }
  var toolbarBackground: UIColor? { get }
  var surfaceBackground: UIColor? { get }
  var surfaceSecondary: UIColor? { get }
  var textPrimary: UIColor? { get }
  var textSecondary: UIColor? { get }
  var textTertiary: UIColor? { get }
  var borderColor: UIColor? { get }
  var overlayBackground: UIColor? { get }
  var cardBackground: UIColor? { get }
  var searchBarBackground: UIColor? { get }
  var buttonBackground: UIColor? { get }
  var buttonSecondaryBackground: UIColor? { get }
  var sheetTintColor: UIColor? { get }
  var logoutRed: UIColor { get }

  var id: String { get }
  var name: String { get }
}

struct IOSThemeSnapshot: Equatable {
  let preset: AppThemePreset
  let variant: ThemeAppearanceVariant
  let primary: ThemeColorValue
  let chatCanvas: ThemeColorValue
  let outgoingBubble: ThemeColorValue
  let incomingBubble: ThemeColorValue
  let incomingText: ThemeColorValue
  let incomingSecondaryText: ThemeColorValue
  let outgoingLighting: ThemeBubbleLightingAlphas
  let incomingLighting: ThemeBubbleLightingAlphas
  /// What is drawn behind the messages; nil for the plain canvas.
  let background: ChatBackgroundLook?

  /// What the bar and the fade over the chat's two ends blend into.
  var chatTop: ThemeColorValue { background?.topColor ?? chatCanvas }
  var chatBottom: ThemeColorValue { background?.bottomColor ?? chatCanvas }
  /// `ThemeManager.chatLabel` in this appearance. Equal to the next one, which drawn text needs to be found again.
  var chatLabel: UIColor { background?.labelColor.uiColor ?? .secondaryLabel }
  /// Behind dates and notices, so symbols and photos don't run through them; nil on a plain chat.
  var labelCapsule: UIColor? { background?.capsuleColor.uiColor }

  func bubbleGradient(outgoing: Bool) -> MessageBubbleGradient {
    if outgoing, let colors = background?.bubble {
      return .colors(top: colors.top.uiColor, bottom: colors.bottom.uiColor)
    }
    let lighting = outgoing ? outgoingLighting : incomingLighting
    return .lit(top: CGFloat(lighting.top), bottom: CGFloat(lighting.bottom))
  }

  static func resolve(
    preset: AppThemePreset,
    variant: ThemeAppearanceVariant,
    background: ChatBackgroundOptions = ChatBackgroundOptions()
  ) -> Self {
    let nativeCanvas = ThemeColorValue(rgb: variant == .dark ? 0x000000 : 0xFFFFFF)
    let palette = ThemeCatalog.palette(
      preset: preset,
      variant: variant,
      systemCanvas: nativeCanvas
    )
    let chatCanvas = preset == .system
      ? nativeCanvas
      : nativeCanvas.blended(with: palette.canvas, amount: variant == .dark ? 0.189 : 0.126)
    let sharedIncomingBubble = ThemeCatalog.secondaryBubble(preset: preset, variant: variant)
    let sharedIncomingLighting = ThemeCatalog.messageBubbleGradientOverlayAlphas(
      variant: variant,
      outgoing: false
    )
    let look = background.look(canvas: chatCanvas, accent: palette.primary, variant: variant)
    let incomingBubble = look?.incomingBubble
      ?? (variant == .dark ? ThemeColorValue(rgb: 0x24262A) : sharedIncomingBubble)
    let incomingLighting = variant == .dark
      ? ThemeBubbleLightingAlphas(
        top: sharedIncomingLighting.top * 0.5,
        bottom: sharedIncomingLighting.bottom * 0.5
      )
      : sharedIncomingLighting

    return Self(
      preset: preset,
      variant: variant,
      primary: palette.primary,
      chatCanvas: chatCanvas,
      outgoingBubble: look?.bubble.bottom ?? palette.bubble,
      incomingBubble: incomingBubble,
      incomingText: .init(rgb: variant == .dark ? 0xFFFFFF : 0x000000),
      incomingSecondaryText: .init(
        rgb: variant == .dark ? 0xFFFFFF : 0x000000,
        alpha: variant == .dark ? 0.7 : 0.58
      ),
      outgoingLighting: ThemeCatalog.messageBubbleGradientOverlayAlphas(
        variant: variant,
        outgoing: true
      ),
      incomingLighting: incomingLighting,
      background: look
    )
  }
}

final class ThemeManager: ObservableObject {
  static let shared = ThemeManager()

  static let themes: [SharedThemeConfig] = AppThemePreset.allCases.map { SharedThemeConfig(preset: $0) }

  private let defaults = UserDefaults.standard
  private let selectedPresetKey = "iosAppThemePreset"
  private let legacyThemeKey = "selected_theme_id"

  @Published private(set) var selectedPreset: AppThemePreset {
    didSet {
      defaults.set(selectedPreset.rawValue, forKey: selectedPresetKey)
    }
  }

  /// The chat background, chosen in Settings.
  @Published var background = ChatBackgroundOptions.stored() {
    didSet { if background != oldValue { background.store() } }
  }

  /// A photo is personal, so it doesn't stay on the device after signing out.
  func removeBackgroundPhoto() {
    background = background.withoutPhoto
    ChatBackgroundPhotos.removeAll()
  }

  init() {
    if let savedPreset = defaults.string(forKey: selectedPresetKey),
       let preset = AppThemePreset(rawValue: savedPreset) {
      selectedPreset = preset
    } else {
      let legacyIdentifier = defaults.string(forKey: legacyThemeKey)
      selectedPreset = AppThemePreset(migratingLegacyIOSIdentifier: legacyIdentifier)
      if legacyIdentifier != nil {
        defaults.set(selectedPreset.rawValue, forKey: selectedPresetKey)
      }
    }
  }

  var selected: ThemeConfig {
    SharedThemeConfig(preset: selectedPreset, background: background)
  }

  func snapshot(variant: ThemeAppearanceVariant) -> IOSThemeSnapshot {
    .resolve(preset: selectedPreset, variant: variant, background: background)
  }

  /// Small text right on the chat, such as names: the system's gray, or what reads on the background.
  static var chatLabel: UIColor {
    guard shared.background.isOn else { return .secondaryLabel }
    return UIColor { traits in
      shared.snapshot(variant: traits.userInterfaceStyle == .dark ? .dark : .light).chatLabel
    }
  }

  /// Draws the background ahead, so the first chat opens with it.
  @MainActor
  func prepareBackground(variant: ThemeAppearanceVariant, scale: CGFloat) {
    ChatBackgroundPictures.shared.prepare(
      snapshot(variant: variant).background, size: UIScreen.main.bounds.size, scale: scale
    )
  }

  func switchToTheme(_ theme: ThemeConfig) {
    switchToTheme(withID: theme.id)
  }

  func switchToTheme(withID id: String) {
    guard let preset = AppThemePreset(rawValue: id), preset != selectedPreset else { return }
    selectedPreset = preset
  }

  func resetToDefaultTheme() {
    selectedPreset = .system
  }

  // MARK: - Helper Methods

  static func findTheme(withID id: String) -> ThemeConfig? {
    themes.first { $0.id == id }
  }
}

struct SharedThemeConfig: ThemeConfig {
  let preset: AppThemePreset
  var background = ChatBackgroundOptions()

  private func dynamicColor(_ keyPath: KeyPath<IOSThemeSnapshot, ThemeColorValue>) -> UIColor {
    UIColor { traits in
      IOSThemeSnapshot.resolve(
        preset: preset,
        variant: traits.userInterfaceStyle == .dark ? .dark : .light,
        background: background
      )[keyPath: keyPath].uiColor
    }
  }

  var backgroundColor: UIColor { dynamicColor(\.chatCanvas) }
  var accent: UIColor { dynamicColor(\.primary) }
  var bubbleBackground: UIColor { dynamicColor(\.outgoingBubble) }
  var incomingBubbleBackground: UIColor { dynamicColor(\.incomingBubble) }
  var failedBubbleBackground: UIColor { .systemRed }
  var primaryTextColor: UIColor? { dynamicColor(\.incomingText) }
  var secondaryTextColor: UIColor? { dynamicColor(\.incomingSecondaryText) }
  // Reactions: your own is filled (white on outgoing bubbles, the accent on incoming ones), others
  // are tinted with that color so the pill reads on the bubble, as in Telegram.
  var reactionOutgoingPrimary: UIColor? { .white }
  var reactionOutgoingSecoundry: UIColor? { UIColor.white.withAlphaComponent(0.2) }
  var reactionIncomingPrimary: UIColor? { accent }
  var reactionIncomingSecoundry: UIColor? {
    let accent = accent
    return UIColor { traits in
      accent.resolvedColor(with: traits).withAlphaComponent(traits.userInterfaceStyle == .dark ? 0.2 : 0.12)
    }
  }
  var documentIconBackground: UIColor? { accent.withAlphaComponent(0.16) }
  var listRowBackground: UIColor? { nil }
  var listSeparatorColor: UIColor? { nil }
  var navigationBarBackground: UIColor? { nil }
  var toolbarBackground: UIColor? { nil }
  var surfaceBackground: UIColor? { nil }
  var surfaceSecondary: UIColor? { nil }
  var textPrimary: UIColor? { nil }
  var textSecondary: UIColor? { nil }
  var textTertiary: UIColor? { nil }
  var borderColor: UIColor? { nil }
  var overlayBackground: UIColor? { nil }
  var cardBackground: UIColor? { nil }
  var searchBarBackground: UIColor? { nil }
  var buttonBackground: UIColor? { accent }
  var buttonSecondaryBackground: UIColor? { nil }
  var sheetTintColor: UIColor? { accent }
  var logoutRed: UIColor { .systemRed }
  var id: String { preset.rawValue }
  var name: String { preset.title }
}

extension ThemeAppearanceVariant {
  init(colorScheme: ColorScheme) {
    self = colorScheme == .dark ? .dark : .light
  }
}

extension ThemeColorValue {
  init(uiColor: UIColor) {
    var red: CGFloat = 0, green: CGFloat = 0, blue: CGFloat = 0, alpha: CGFloat = 0
    uiColor.getRed(&red, green: &green, blue: &blue, alpha: &alpha)
    self.init(red: min(max(red, 0), 1), green: min(max(green, 0), 1), blue: min(max(blue, 0), 1), alpha: alpha)
  }

  var uiColor: UIColor {
    UIColor(
      red: CGFloat(red),
      green: CGFloat(green),
      blue: CGFloat(blue),
      alpha: CGFloat(alpha)
    )
  }

  func blended(with other: ThemeColorValue, amount: Double) -> ThemeColorValue {
    let fraction = min(max(amount, 0), 1)
    return ThemeColorValue(
      red: red + (other.red - red) * fraction,
      green: green + (other.green - green) * fraction,
      blue: blue + (other.blue - blue) * fraction,
      alpha: alpha + (other.alpha - alpha) * fraction
    )
  }
}

// MARK: - SwiftUI Color Extensions

extension ThemeManager {
  var surfaceBackgroundColor: Color {
    Color(selected.surfaceBackground ?? .secondarySystemBackground)
  }

  var surfaceSecondaryColor: Color {
    Color(selected.surfaceSecondary ?? .tertiarySystemBackground)
  }

  var textPrimaryColor: Color {
    Color(selected.textPrimary ?? .label)
  }

  var textSecondaryColor: Color {
    Color(selected.textSecondary ?? .secondaryLabel)
  }

  var textTertiaryColor: Color {
    Color(selected.textTertiary ?? .tertiaryLabel)
  }

  var borderColor: Color {
    Color(selected.borderColor ?? .separator)
  }

  var overlayBackgroundColor: Color {
    Color(selected.overlayBackground ?? .systemGray)
  }

  var cardBackgroundColor: Color {
    Color(selected.cardBackground ?? .secondarySystemBackground)
  }

  var searchBarBackgroundColor: Color {
    Color(selected.searchBarBackground ?? .systemGray6)
  }

  var buttonBackgroundColor: Color {
    Color(selected.buttonBackground ?? selected.accent)
  }

  var buttonSecondaryBackgroundColor: Color {
    Color(selected.buttonSecondaryBackground ?? .systemGray2)
  }

  var accentColor: Color {
    Color(selected.accent)
  }

  var sheetTintColor: Color {
    Color(selected.sheetTintColor ?? selected.accent)
  }

  var logoutRedColor: Color {
    Color(selected.logoutRed)
  }
}
