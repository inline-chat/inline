import AppKit
import Cocoa
import Foundation
import InlineTheme
import SwiftUI

// System colors: https://gist.github.com/andrejilderda/8677c565cddc969e6aae7df48622d47c

public enum Theme {
  // MARK: - General

  public static let pageBackgroundMaterial: NSVisualEffectView.Material = .contentBackground
  public static let whiteOnLight: NSColor = .init(name: "whiteOrBlack") { appearance in
    appearance.name == .darkAqua ? NSColor.black : NSColor.white
  }

  // MARK: - Colors

  public static let colorIconGray: NSColor = .init(name: "colorIconGray") { appearance in
    appearance.name == .darkAqua ?
      NSColor(red: 146 / 255, green: 146 / 255, blue: 146 / 255, alpha: 1) :
      NSColor(red: 188 / 255, green: 188 / 255, blue: 188 / 255, alpha: 1)
  }

  public static let colorTitleTextGray: NSColor = .init(name: "colorTitleTextGray") { appearance in
    appearance.name == .darkAqua ?
      NSColor(red: 160 / 255, green: 160 / 255, blue: 160 / 255, alpha: 1) :
      NSColor(red: 158 / 255, green: 158 / 255, blue: 158 / 255, alpha: 1)
  }

  /// Theme colors are dynamic and keep their identity until the theme changes (see
  /// `ThemeColorCache`): equal values compare equal, so rows can skip work on reconfigure, and a
  /// preset or palette change hands out fresh colors that SwiftUI sees as changed.
  /// These colors must remain unnamed: SwiftUI compares named NSColors by name,
  /// which would make two different theme values appear equal during live updates.
  public static var accentColor: NSColor {
    ThemeColorCache.color(.role(.accent))
  }

  public static var prominentColor: NSColor {
    ThemeColorCache.color(.role(.prominent))
  }

  public static func resolvedColor(
    role: ThemeColorRole,
    preset: AppThemePreset,
    variant: ThemeAppearanceVariant,
    userDefaults: UserDefaults = .standard
  ) -> ThemeColorValue {
    resolvedPalette(
      preset: preset,
      variant: variant,
      userDefaults: userDefaults
    )[role]
  }

  public static func resolvedPalette(
    preset: AppThemePreset,
    variant: ThemeAppearanceVariant,
    userDefaults: UserDefaults = .standard
  ) -> ThemePalette {
    ThemePaletteOverrides.applyingOverrides(
      to: basePalette(preset: preset, variant: variant),
      preset: preset,
      variant: variant,
      userDefaults: userDefaults
    )
  }

  // MARK: - Window

  public static let windowMinimumSize: CGSize = .init(width: 320, height: 300)
  public static var windowBackgroundColor: NSColor {
    windowContentBackgroundColor
  }

  public static var windowContentBackgroundColor: NSColor {
    .init(name: nil) { appearance in
      cachedWindowSurfaceColor(variant: ThemeAppearanceVariant(appearance: appearance))
    }
  }

  /// The window surface for the stored preset and overrides. Resolving it decodes the palette
  /// overrides and blends two colors, and list rows and the toolbar resolve it on scroll and
  /// resize frames, so the result is kept until the preset or the overrides change.
  static func cachedWindowSurfaceColor(
    variant: ThemeAppearanceVariant,
    userDefaults: UserDefaults = .standard
  ) -> NSColor {
    WindowSurfaceColorCache.color(variant: variant, userDefaults: userDefaults)
  }

  public static var settingsWindowBackgroundColor: NSColor {
    windowContentBackgroundColor
  }

  public static func resolvedWindowSurfaceColor(
    preset: AppThemePreset,
    variant: ThemeAppearanceVariant,
    userDefaults: UserDefaults = .standard
  ) -> ThemeColorValue {
    let appearance = variant.nsAppearance
    let native = NSColor.windowBackgroundColor.resolvedColor(with: appearance)
    guard preset != .system else {
      return ThemeColorValue(nsColor: native, appearance: appearance)
    }

    let canvas = resolvedPalette(
      preset: preset,
      variant: variant,
      userDefaults: userDefaults
    ).canvas.nsColor
    let amount: CGFloat = variant == .dark ? 0.084 : 0.056
    let surface = native.blended(withFraction: amount, of: canvas) ?? native
    return ThemeColorValue(nsColor: surface, appearance: appearance)
  }

  public static var sidebarOverlayColor: NSColor {
    .init(name: nil) { appearance in
      let preset = ThemePreference.selectedPreset()
      let variant = ThemeAppearanceVariant(appearance: appearance)
      return resolvedSidebarOverlayColor(preset: preset, variant: variant).nsColor
    }
  }

  public static func resolvedSidebarOverlayColor(
    preset: AppThemePreset,
    variant: ThemeAppearanceVariant,
    userDefaults: UserDefaults = .standard
  ) -> ThemeColorValue {
    guard ThemePreference.sidebarGlassAndTintEnabled(userDefaults: userDefaults),
          preset != .system
    else {
      return ThemeColorValue(red: 0, green: 0, blue: 0, alpha: 0)
    }

    let accent = resolvedColor(
      role: .accent,
      preset: preset,
      variant: variant,
      userDefaults: userDefaults
    ).nsColor.withAlphaComponent(variant == .dark ? 0.042 : 0.02625)
    return ThemeColorValue(nsColor: accent, appearance: variant.nsAppearance)
  }

  /// A subtle inspector-like tint that still belongs to the main chat surface family.
  public static var replyThreadPaneBackgroundColor: NSColor {
    .init(name: nil) { appearance in
      let background = windowContentBackgroundColor.resolvedColor(with: appearance)
      guard ThemePreference.selectedPreset() != .system else { return background }
      let isDark = appearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
      let tint = isDark ? NSColor.white : NSColor.black
      return background.blended(withFraction: 0.025, of: tint) ?? background
    }
  }

  // MARK: - Main View & Split View

  public static let collapseSidebarAtWindowSize: CGFloat = 500
  public static let toolbarHeight: CGFloat = 46

  // MARK: - Tab Bar

  public static let tabBarHeight: CGFloat = 42
  public static let tabBarItemHeight: CGFloat = 36
  public static let tabBarItemInset: CGFloat = 4

  // MARK: - Main Split View

  public static let mainSplitViewUseFullBleedContent: Bool = false
  public static let mainSplitViewInnerPadding: CGFloat = 7
  public static let mainSplitViewContentRadius: CGFloat = 11

  // MARK: - Sidebar

  /// 190 is minimum that fits both sidebar collapse button and plus button
  public static let minimumSidebarWidth: CGFloat = 180
  public static let idealSidebarWidth: CGFloat = 240
  public static let maximumSidebarWidth: CGFloat = 340
  public static let sidebarItemRadius: CGFloat = 10
  public static let sidebarItemPadding: CGFloat = 7.0
  // extra to above padding. note: weird thing is making this 3.0 fucks up home sidebar.
  public static let sidebarItemLeadingGutter: CGFloat = 4.0
  public static let sidebarItemSpacing: CGFloat = 1
  public static let sidebarTopItemFont: Font = .body.weight(.regular)
  public static let sidebarTopItemHeight: CGFloat = 24

  public static let sidebarIconSpacing: CGFloat = 9
  public static let sidebarTitleIconSize: CGFloat = 24
  public static let sidebarIconSize: CGFloat = 24
  public static let sidebarItemHeight: CGFloat = 34
  public static let sidebarTitleItemFont: Font = .system(size: 13.0, weight: .medium)
  public static let sidebarItemFont: Font = .system(size: 13.0, weight: .regular)
  public static let sidebarContentSideSpacing: CGFloat = 17.0 // from inner content of item to edge of sidebar
  public static let sidebarItemInnerSpacing: CGFloat =
    11.0 // from inner content of item to edge of content active/hover style
  public static let sidebarItemOuterSpacing: CGFloat = Theme.sidebarContentSideSpacing - Theme.sidebarItemInnerSpacing
  public static let sidebarItemUnreadDotSize: CGFloat = 5.0
  /// Centers the dot between the row's leading edge and the avatar.
  public static let sidebarItemUnreadDotLeadingSpacing: CGFloat =
    (Theme.sidebarItemInnerSpacing - Theme.sidebarItemUnreadDotSize) / 2
  public static let sidebarNativeDefaultEdgeInsets: CGFloat = 16.0
  /// Resolve before applying opacity so previews stay legible in vibrant appearances.
  /// Matches secondary label strength (0.50 light, 0.55 dark) so the title leads.
  public static let sidebarPreviewTextColor: NSColor = .init(name: nil) { appearance in
    let isDark = appearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
    return NSColor.labelColor.resolvedColor(with: appearance)
      .withAlphaComponent(isDark ? 0.55 : 0.50)
  }

  /// Inactive windows dim titles to secondary label; previews stay a step below them.
  public static let sidebarInactivePreviewTextColor: NSColor = .init(name: nil) { appearance in
    let isDark = appearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
    return NSColor.labelColor.resolvedColor(with: appearance)
      .withAlphaComponent(isDark ? 0.35 : 0.32)
  }

  // MARK: - Message View

  public static var messageMaxWidth: CGFloat { ChatTypography.current.bubbleMaxWidth }
  public static let messageOuterVerticalPadding: CGFloat = 1.0 // gap between consequetive messages
  /// Gap between consecutive bubbles. A row keeps `messageOuterVerticalPadding` below its bubble
  /// (the avatar rests on it) and puts the rest above.
  public static let messageBubbleGap: CGFloat = 3
  public static let messageBubbleOuterTopPadding: CGFloat = messageBubbleGap - messageOuterVerticalPadding
  public static let messageSidePadding: CGFloat = 16.0
  public static let messageAvatarSize: CGFloat = 28
  // between avatar and content
  public static let messageHorizontalStackSpacing: CGFloat = 8.0
  public static let messageNameLabelHeight: CGFloat = 16
  public nonisolated(unsafe) static let messageTextFont: NSFont = .systemFont(
    ofSize: NSFont.systemFontSize
  )
  public static let messageTextFontSize: Double = NSFont.systemFontSize
  public static let messageTextFontSizeSingleEmoji = 64.0
  public static let messageTextFontSizeThreeEmojis = 42.0
  public static let messageTextFontSizeManyEmojis = 18.0
  public static let messageTextLineFragmentPadding: CGFloat = 0
  public static let messageTextContainerInset: NSSize = .zero
  public static let messageTextViewPadding: CGFloat = 0
  public static let messageContentViewSpacing: CGFloat = 8.0
  static var messageRowMaxWidth: CGFloat {
    Theme.messageMaxWidth + Theme.messageAvatarSize + Theme.messageSidePadding + Theme
      .messageHorizontalStackSpacing + Theme.messageRowSafeAreaInset
  }

  // - after bubble -
  public static var messageBubblePrimaryBgColor: NSColor {
    ThemeColorCache.color(.primaryBubble)
  }

  /// Names and other small text right on the chat: the usual gray, or what reads on the chat background.
  public static var chatLabelColor: NSColor {
    ThemeColorCache.color(.chatLabel)
  }

  /// Behind dates and notices on a chat background; clear on a plain chat.
  public static var chatCapsuleColor: NSColor {
    ThemeColorCache.color(.chatCapsule)
  }

  /// What a bubble runs between from the top of the window to its bottom.
  public enum MessageBubbleGradient: Equatable {
    /// White laid over the bubble's own color, this strong.
    case lit(top: CGFloat, bottom: CGFloat)
    /// Two colors, on a chat background.
    case colors(top: NSColor, bottom: NSColor)

    /// What the gradient over the bubble's fill is drawn with.
    public var layerColors: [CGColor] {
      switch self {
      case let .lit(top, bottom):
        [NSColor.white.withAlphaComponent(top).cgColor, NSColor.white.withAlphaComponent(bottom).cgColor]
      case let .colors(top, bottom): [top.cgColor, bottom.cgColor]
      }
    }
  }

  public static func messageBubbleGradient(appearance: NSAppearance, outgoing: Bool) -> MessageBubbleGradient {
    let variant = ThemeAppearanceVariant(appearance: appearance)
    if outgoing, ChatBackgroundPreference.isOn {
      return .colors(
        top: ThemeColorCache.resolvedColor(.primaryBubbleTop, variant: variant),
        bottom: ThemeColorCache.resolvedColor(.primaryBubble, variant: variant)
      )
    }
    let alphas = messageBubbleGradientOverlayAlphas(variant: variant, outgoing: outgoing)
    // White over a dark bubble turns it into a gray that looks dirty next to color.
    let strength: CGFloat = variant == .dark && ChatBackgroundPreference.isOn ? 0.5 : 1
    return .lit(top: alphas.top * strength, bottom: alphas.bottom * strength)
  }

  public static let messageBubbleGradientTopOverlayAlpha = CGFloat(
    ThemeCatalog.messageBubbleGradientTopOverlayAlpha
  )
  public static let messageBubbleGradientBottomOverlayAlpha = CGFloat(
    ThemeCatalog.messageBubbleGradientBottomOverlayAlpha
  )

  public static func messageBubbleGradientOverlayAlphas(
    variant: ThemeAppearanceVariant,
    outgoing: Bool
  ) -> (top: CGFloat, bottom: CGFloat) {
    let alphas = ThemeCatalog.messageBubbleGradientOverlayAlphas(
      variant: variant,
      outgoing: outgoing
    )
    return (CGFloat(alphas.top), CGFloat(alphas.bottom))
  }

  public static func messageBubbleGradientOverlayAlphas(
    appearance: NSAppearance,
    outgoing: Bool
  ) -> (top: CGFloat, bottom: CGFloat) {
    messageBubbleGradientOverlayAlphas(
      variant: ThemeAppearanceVariant(appearance: appearance),
      outgoing: outgoing
    )
  }

  public static func messageBubbleGradientOverlayAlpha(
    atWindowFraction fraction: CGFloat
  ) -> CGFloat {
    let progress = min(max(fraction, 0), 1)
    return messageBubbleGradientTopOverlayAlpha
      + (messageBubbleGradientBottomOverlayAlpha - messageBubbleGradientTopOverlayAlpha) * progress
  }

  public static func messageBubbleGradientOverlayAlpha(
    atWindowFraction fraction: CGFloat,
    variant: ThemeAppearanceVariant,
    outgoing: Bool
  ) -> CGFloat {
    CGFloat(ThemeCatalog.messageBubbleGradientOverlayAlpha(
      atViewportFraction: Double(fraction),
      variant: variant,
      outgoing: outgoing
    ))
  }

  public static var messageBubbleSecondaryBgColor: NSColor {
    ThemeColorCache.color(.secondaryBubble)
  }

  public static func resolvedSecondaryBubbleColor(
    preset: AppThemePreset,
    variant: ThemeAppearanceVariant,
    userDefaults: UserDefaults = .standard
  ) -> ThemeColorValue {
    ThemeCatalog.secondaryBubble(preset: preset, variant: variant)
  }

  public static var messageBubbleSecondaryTextColor: NSColor {
    ThemeColorCache.color(.secondaryBubbleText)
  }

  public static func resolvedSecondaryBubbleTextColor(
    variant: ThemeAppearanceVariant
  ) -> ThemeColorValue {
    if variant == .dark {
      return .init(rgb: 0xFFFFFF)
    }
    return ThemeColorValue(nsColor: .labelColor, appearance: variant.nsAppearance)
  }

  public static var messageBubbleSecondaryLinkColor: NSColor {
    ThemeColorCache.color(.secondaryBubbleLink)
  }

  public static func resolvedSecondaryBubbleLinkColor(
    preset: AppThemePreset,
    variant: ThemeAppearanceVariant,
    userDefaults: UserDefaults = .standard
  ) -> ThemeColorValue {
    let primary = resolvedPalette(
      preset: preset,
      variant: variant,
      userDefaults: userDefaults
    ).primary

    let resolved = primary.nsColor.usingColorSpace(.sRGB) ?? primary.nsColor
    var hue: CGFloat = 0
    var saturation: CGFloat = 0
    var brightness: CGFloat = 0
    var alpha: CGFloat = 0
    resolved.getHue(
      &hue,
      saturation: &saturation,
      brightness: &brightness,
      alpha: &alpha
    )

    let color: NSColor
    switch variant {
    case .light:
      // Keep authored accents that already have enough weight. Only cap very
      // bright colors, such as System cyan, to add a small amount of contrast.
      color = NSColor(
        colorSpace: .sRGB,
        hue: hue,
        saturation: saturation,
        brightness: min(brightness, 0.88),
        alpha: alpha
      )
    case .dark:
      // Preserve the primary hue and a visible amount of its saturation while
      // raising brightness. This produces accent-colored ink, not white ink
      // with a trace of the theme color.
      color = NSColor(
        colorSpace: .sRGB,
        hue: hue,
        saturation: saturation * 0.48,
        brightness: max(0.9, min(1, brightness + 0.15)),
        alpha: alpha
      )
    }
    return ThemeColorValue(nsColor: color, appearance: variant.nsAppearance)
  }

  /// used for bubbles diff to edge
  public static let messageRowSafeAreaInset: CGFloat = 50.0
  public static var messageBubbleContentHorizontalInset: CGFloat { ChatTypography.current.bubbleHorizontalInset }
  public static var messageBubbleCornerRadius: CGFloat { messageBubbleCornerRadius(for: .current) }
  public static let messageTimeHeight: CGFloat = 13.0
  public static var messageTextOnlyVerticalInsets: CGFloat { ChatTypography.current.bubbleVerticalInset }
  public static let messageTextAndPhotoSpacing: CGFloat = 10.0
  public static let messageTextAndTimeSpacing: CGFloat = 0.0

  /// Just over half a one-line bubble's height (15 pt at the default size), so a one-line bubble
  /// stays a pill at every text size. Whole points, for a crisp tail.
  public static func messageBubbleCornerRadius(for typography: ChatTypography) -> CGFloat {
    floor(messageSingleLineBubbleHeight(for: typography) / 2) + 1
  }

  /// 28 pt at the default size.
  public static func messageSingleLineBubbleHeight(for typography: ChatTypography) -> CGFloat {
    typography.singleLineHeight + 2 * typography.bubbleVerticalInset
  }

  /// Room above and below a message in Minimal: half the gap between two of them. One-line messages sit a little closer
  /// together, longer ones as far apart as paragraphs (5 and 6 pt at the default size).
  public static func messageMinimalRoom(isOneLine: Bool, for typography: ChatTypography) -> CGFloat {
    (typography.textGap(isOneLine ? .message : .paragraph, at: typography.pointSize) / 2).rounded(.up)
  }

  /// Room above a new sender's name in Minimal, on top of the message above's own (9 pt at the default size).
  public static func messageMinimalGroupSpacing(for typography: ChatTypography) -> CGFloat {
    typography.scaled(8) + typography.lineSpacing
  }

  // MARK: - Chat View

  public static let chatToolbarIconSize: CGFloat = 30
  /// Renderer-safe minimum for a chat column, including reply-thread panes.
  /// Message/media plans reserve fixed avatar and side insets; validate all narrow
  /// message variants before lowering this contract.
  public static let chatViewMinWidth: CGFloat = 315
  public static let messageGroupSpacing: CGFloat = 8
  public static let messageListTopInset: CGFloat = 14
  public static let messageListBottomInset: CGFloat = 10
  /// A reply preview: padding and the sender line, plus one line of message text
  /// at the chat size (40 pt at the default 13 pt).
  public static var embeddedMessageHeight: CGFloat {
    embeddedMessageChromeHeight + ChatTypography.naturalLineHeight(of: ChatTypography.current.font)
  }

  public static let embeddedMessageChromeHeight: CGFloat = 24
  /// The reply pill in a message, in both message styles: tighter than the composer's preview, with the same text
  /// (35 pt at the default 13 pt).
  public static var messageReplyHeight: CGFloat {
    2 * messageReplyVerticalPadding + messageReplyNameLineHeight
      + ChatTypography.naturalLineHeight(of: ChatTypography.current.font)
  }

  public static let messageReplyVerticalPadding: CGFloat = 2
  /// From the top of the sender's name to the top of the text under it.
  public static let messageReplyNameLineHeight: CGFloat = 15
  /// Pinned messages sit in the chat header, which keeps a fixed height.
  public static let pinnedMessageHeight: CGFloat = 40
  public static let documentViewHeight: CGFloat = 36.0
  public static let documentViewWidth: CGFloat = 200.0
  public static let attachmentViewWidth: CGFloat = 260.0
  public static let externalTaskViewHeight: CGFloat = 46.0
  public static let urlPreviewCompactHeight: CGFloat = 40.0
  public static let urlPreviewLargeHeight: CGFloat = 182.0
  public static let urlPreviewHeight: CGFloat = urlPreviewCompactHeight
  public static let loomPreviewHeight: CGFloat = urlPreviewLargeHeight
  public static let urlPreviewGroupSpacing: CGFloat = 5.0
  public static let urlPreviewGroupBottomSpacing: CGFloat = 2.0
  public static let messageAttachmentsSpacing: CGFloat = 4.0
  public static let scrollButtonSize: CGFloat = 34.0

  public static let composeMinHeight: CGFloat = 44
  public static let composeAttachmentsVPadding: CGFloat = 6
  public static let composeAttachmentImageHeight: CGFloat = 80
  public static let composeButtonSize: CGFloat = 28
  public static let composeTextViewHorizontalPadding: CGFloat = 10.0
  public static let composeVerticalPadding: CGFloat = 2.0 // inner, higher makes 2 line compose increase height
  public static let composeOuterSpacing: CGFloat = 18 // horizontal
  public static let composeOutlineColor: NSColor = .init(name: "composeOutlineColor") { appearance in
    appearance.name == .darkAqua ? NSColor.white
      .withAlphaComponent(0.1) : NSColor.black
      .withAlphaComponent(0.09)
  }

  /// The value a cached dynamic theme color resolves to for the stored preset and overrides.
  static func resolvedDynamicColor(
    _ key: ThemeColorCache.Key,
    preset: AppThemePreset,
    variant: ThemeAppearanceVariant
  ) -> NSColor {
    switch key {
    case let .role(role):
      resolvedColor(role: role, preset: preset, variant: variant).nsColor
    case .primaryBubble:
      (chatBackgroundLook(variant)?.bubble.bottom ?? resolvedColor(role: .bubble, preset: preset, variant: variant))
        .nsColor
    case .primaryBubbleTop:
      (chatBackgroundLook(variant)?.bubble.top ?? resolvedColor(role: .bubble, preset: preset, variant: variant))
        .nsColor
    case .chatLabel:
      chatBackgroundLook(variant)?.labelColor.nsColor
        ?? NSColor.secondaryLabelColor.resolvedColor(with: variant.nsAppearance)
    case .chatCapsule:
      chatBackgroundLook(variant)?.capsuleColor.nsColor ?? .clear
    case .secondaryBubble:
      (chatBackgroundLook(variant)?.incomingBubble ?? resolvedSecondaryBubbleColor(preset: preset, variant: variant))
        .nsColor
    case .secondaryBubbleText:
      resolvedSecondaryBubbleTextColor(variant: variant).nsColor
    case .secondaryBubbleLink:
      resolvedSecondaryBubbleLinkColor(preset: preset, variant: variant).nsColor
    }
  }

  private static func chatBackgroundLook(_ variant: ThemeAppearanceVariant) -> ChatBackgroundLook? {
    ChatBackgroundPreference.look(canvas: windowContentBackgroundColor, appearance: variant.nsAppearance)
  }

  private static func basePalette(
    preset: AppThemePreset,
    variant: ThemeAppearanceVariant
  ) -> ThemePalette {
    ThemeCatalog.palette(
      preset: preset,
      variant: variant,
      systemCanvas: ThemeColorValue(
        nsColor: .windowBackgroundColor,
        appearance: variant.nsAppearance
      )
    )
  }

  // MARK: - Devtools

  public static let devtoolsHeight: CGFloat = 30
}

extension NSColor {
  convenience init(_ name: String, light: NSColor, dark: NSColor) {
    self.init(name: name) { appearance in
      appearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua ? dark : light
    }
  }

  fileprivate func resolvedColor(with appearance: NSAppearance) -> NSColor {
    var resolved: NSColor = self
    appearance.performAsCurrentDrawingAppearance {
      resolved = self.usingType(.componentBased) ?? self.usingColorSpace(.deviceRGB) ?? self
    }
    return resolved
  }
}

private enum WindowSurfaceColorCache {
  private struct Key: Equatable {
    let defaults: ObjectIdentifier
    let preset: AppThemePreset
    let overrides: Data?
  }

  private static let lock = NSLock()
  nonisolated(unsafe) private static var entries: [ThemeAppearanceVariant: (key: Key, color: NSColor)] = [:]

  static func color(variant: ThemeAppearanceVariant, userDefaults: UserDefaults) -> NSColor {
    let key = Key(
      defaults: ObjectIdentifier(userDefaults),
      preset: ThemePreference.selectedPreset(userDefaults: userDefaults),
      overrides: userDefaults.data(forKey: ThemePaletteOverrides.storageKey)
    )
    lock.lock()
    let cached = entries[variant]
    lock.unlock()
    if let cached, cached.key == key {
      return cached.color
    }

    let color = Theme.resolvedWindowSurfaceColor(
      preset: key.preset,
      variant: variant,
      userDefaults: userDefaults
    ).nsColor
    lock.lock()
    entries[variant] = (key, color)
    lock.unlock()
    return color
  }
}

/// Dynamic theme colors and their resolved values, kept until the theme changes.
///
/// Message rows read these on every configure and resolve them on every draw. A fresh dynamic
/// color per access made equal colors compare unequal (so views redrew for nothing), and each
/// resolve read the preset from user defaults and rebuilt the palette, decoding the overrides.
/// Writing the preset or the overrides drops the cache (user defaults post their change
/// synchronously on the writing thread), so the next access hands out new color objects and
/// colors already handed out resolve to the new theme.
enum ThemeColorCache {
  enum Key: Hashable, Sendable {
    case role(ThemeColorRole)
    /// Where an outgoing bubble's gradient ends, and its color wherever it has none.
    case primaryBubble
    case primaryBubbleTop
    case chatLabel
    case chatCapsule
    case secondaryBubble
    case secondaryBubbleText
    case secondaryBubbleLink
  }

  private struct ResolvedKey: Hashable {
    let key: Key
    let variant: ThemeAppearanceVariant
  }

  /// The stored values the cached colors depend on.
  private struct Inputs: Equatable {
    let preset: String?
    let overrides: Data?
    let chatBackground: String?
    let renderStyle: String?

    static func current() -> Inputs {
      let defaults = UserDefaults.standard
      return Inputs(
        preset: defaults.string(forKey: ThemePreference.selectedPresetKey),
        overrides: defaults.data(forKey: ThemePaletteOverrides.storageKey),
        chatBackground: defaults.string(forKey: ChatBackgroundOptions.defaultsKey),
        renderStyle: defaults.string(forKey: ChatBackgroundPreference.renderStyleKey)
      )
    }
  }

  private static let lock = NSLock()
  nonisolated(unsafe) private static var generation = 0
  nonisolated(unsafe) private static var inputs: Inputs?
  nonisolated(unsafe) private static var colors: [Key: NSColor] = [:]
  nonisolated(unsafe) private static var resolved: [ResolvedKey: NSColor] = [:]
  nonisolated(unsafe) private static var chatBackgroundIsOn: Bool?

  /// Rows ask on every configure, and the answer is inside stored JSON.
  static var hasChatBackground: Bool {
    _ = isObserving
    lock.lock()
    if let chatBackgroundIsOn {
      lock.unlock()
      return chatBackgroundIsOn
    }
    let generation = generation
    lock.unlock()
    let isOn = ChatBackgroundPreference.storedIsOn()
    lock.lock()
    if generation == self.generation { chatBackgroundIsOn = isOn }
    lock.unlock()
    return isOn
  }

  private static let isObserving: Bool = {
    let current = Inputs.current()
    lock.lock()
    inputs = current
    lock.unlock()
    let center = NotificationCenter.default
    _ = center.addObserver(forName: UserDefaults.didChangeNotification, object: nil, queue: nil) { _ in
      storedInputsMayHaveChanged()
    }
    // The System preset's canvas is the native window background.
    _ = center.addObserver(forName: NSColor.systemColorsDidChangeNotification, object: nil, queue: nil) { _ in
      invalidate()
    }
    return true
  }()

  static func color(_ key: Key) -> NSColor {
    _ = isObserving
    lock.lock()
    defer { lock.unlock() }
    if let color = colors[key] { return color }
    let color = NSColor(name: nil) { appearance in
      resolvedColor(key, variant: ThemeAppearanceVariant(appearance: appearance))
    }
    colors[key] = color
    return color
  }

  static func resolvedColor(_ key: Key, variant: ThemeAppearanceVariant) -> NSColor {
    let resolvedKey = ResolvedKey(key: key, variant: variant)
    lock.lock()
    if let color = resolved[resolvedKey] {
      lock.unlock()
      return color
    }
    let generation = generation
    lock.unlock()

    // Outside the lock: resolving may read and migrate stored overrides, which posts a change.
    let color = Theme.resolvedDynamicColor(key, preset: ThemePreference.selectedPreset(), variant: variant)
    lock.lock()
    if generation == self.generation {
      resolved[resolvedKey] = color
    }
    lock.unlock()
    return color
  }

  /// Drops the cached colors: the next access creates new ones.
  static func invalidate() {
    lock.lock()
    generation &+= 1
    colors.removeAll()
    resolved.removeAll()
    chatBackgroundIsOn = nil
    lock.unlock()
  }

  private static func storedInputsMayHaveChanged() {
    let current = Inputs.current()
    lock.lock()
    let changed = current != inputs
    inputs = current
    lock.unlock()
    if changed { invalidate() }
  }
}
