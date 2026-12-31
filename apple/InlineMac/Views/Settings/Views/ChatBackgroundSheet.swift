import InlineMacUI
import InlineTheme
import MacTheme
import SwiftUI

/// Appearance › Messages › Chat Background: the chat as it will look, then what goes behind it.
struct ChatBackgroundSheet: View {
  @Environment(\.dismiss) private var dismiss
  @Environment(\.colorScheme) private var colorScheme
  @ObservedObject var settings: AppSettings
  @State private var choosesPhoto = false
  @State private var photoFailed = false

  private let columns = Array(
    repeating: GridItem(.fixed(ChatBackgroundTile.size.width), spacing: 8), count: 8
  )

  var body: some View {
    VStack(alignment: .leading, spacing: 16) {
      VStack(alignment: .leading, spacing: 3) {
        Text("Chat Background")
          .font(.headline)
        Text("Changes apply to open chats as you make them.")
          .font(.caption)
          .foregroundStyle(.secondary)
      }

      preview

      // On a small screen the choices scroll under the preview.
      ViewThatFits(in: .vertical) {
        choices
        ScrollView { choices }
      }

      HStack {
        Button("Choose Photo…") { choosesPhoto = true }
        Spacer()
        Button("Done") { dismiss() }
          .keyboardShortcut(.defaultAction)
      }
    }
    .padding(20)
    .fixedSize(horizontal: true, vertical: false)
    .frame(maxHeight: (NSScreen.main?.visibleFrame.height ?? 900) - 80)
    .fileImporter(isPresented: $choosesPhoto, allowedContentTypes: [.image], onCompletion: keepPhoto)
    .alert("This photo can’t be used", isPresented: $photoFailed) {} message: {
      Text("Try another one.")
    }
  }

  private func keepPhoto(_ result: Result<URL, any Error>) {
    guard case let .success(url) = result else { return }
    Task {
      let photo = await Task.detached(priority: .userInitiated) {
        let isScoped = url.startAccessingSecurityScopedResource()
        defer { if isScoped { url.stopAccessingSecurityScopedResource() } }
        return (try? Data(contentsOf: url)).flatMap(ChatBackgroundPhotos.keep)
      }.value
      guard let photo else { photoFailed = true; return }
      var options = settings.chatBackground
      options.photo = photo
      options.paint = .photo
      settings.chatBackground = options
    }
  }

  // MARK: - Preview

  private var preview: some View {
    let shape = RoundedRectangle(cornerRadius: 12, style: .continuous)
    return VStack(spacing: Theme.messageGroupSpacing) {
      message("Did the new build go out?", isOutgoing: false, at: 0.1 ... 0.25)
      message("Yes, this morning.", isOutgoing: true, at: 0.3 ... 0.45)
      message("Nice, trying it now", isOutgoing: false, at: 0.55 ... 0.7)
      message("Tell me what you think", isOutgoing: true, at: 0.8 ... 1)
    }
    .padding(.horizontal, 14)
    .padding(.vertical, 18)
    .frame(maxWidth: .infinity)
    .background {
      Color(nsColor: Theme.windowContentBackgroundColor)
      ChatBackgroundPreview(look: look(settings.chatBackground))
    }
    .clipShape(shape)
    .overlay { shape.strokeBorder(Color(nsColor: .separatorColor), lineWidth: 0.5) }
    .accessibilityElement(children: .ignore)
    .accessibilityLabel("Preview")
  }

  private func message(_ text: LocalizedStringKey, isOutgoing: Bool, at place: ClosedRange<Double>) -> some View {
    let typography = ChatTypography.current
    return Text(text)
      .font(Font(typography.font))
      .foregroundStyle(isOutgoing ? Color.white : Color(nsColor: Theme.messageBubbleSecondaryTextColor))
      .padding(.horizontal, typography.bubbleHorizontalInset)
      .padding(.vertical, typography.bubbleVerticalInset)
      .background(
        PreviewBubbleFill.style(isOutgoing: isOutgoing, position: place, colorScheme: colorScheme),
        in: RoundedRectangle(cornerRadius: Theme.messageBubbleCornerRadius(for: typography), style: .continuous)
      )
      .frame(maxWidth: .infinity, alignment: isOutgoing ? .trailing : .leading)
  }

  private func look(_ options: ChatBackgroundOptions) -> ChatBackgroundLook? {
    ChatBackgroundPreference.look(
      options, canvas: Theme.windowContentBackgroundColor, appearance: colorScheme.themeVariant.nsAppearance
    )
  }

  // MARK: - Choices

  private var choices: some View {
    let options = settings.chatBackground
    return VStack(alignment: .leading, spacing: 16) {
      group(ChatBackgroundRowTitle.pattern) {
        ForEach(ChatBackgroundSymbols.allCases) { symbols in
          tile(symbols.title, isSelected: options.paint != .photo && options.symbols == symbols) {
            $0.symbols = symbols
            if $0.paint == .photo { $0.paint = .none }
          }
        }
      }

      group(ChatBackgroundRowTitle.gradient) {
        ForEach(ChatBackgroundPaint.gradients) { paint in
          tile(paint.title, showsBubbles: true, isSelected: options.paint == paint) { $0.paint = paint }
        }
      }

      group(ChatBackgroundRowTitle.solid) {
        ForEach([.none] + ChatBackgroundPaint.colors) { paint in
          tile(paint.title, showsBubbles: true, isSelected: options.paint == paint) { $0.paint = paint }
        }
        customColor
      }
    }
  }

  private func group(_ title: String, @ViewBuilder tiles: () -> some View) -> some View {
    VStack(alignment: .leading, spacing: 8) {
      Text(title)
        .font(.subheadline.weight(.semibold))
        .accessibilityAddTraits(.isHeader)
      LazyVGrid(columns: columns, alignment: .leading, spacing: 8, content: tiles)
    }
  }

  private func tile(
    _ title: String, showsBubbles: Bool = false, isSelected: Bool, choose: (inout ChatBackgroundOptions) -> Void
  ) -> some View {
    // Each tile shows what a click gives.
    var options = settings.chatBackground
    choose(&options)
    let look = look(options)
    let preset = settings.appTheme, variant = colorScheme.themeVariant
    return ChatBackgroundTile(
      title: title,
      look: look,
      incomingBubble: showsBubbles
        ? look?.incomingBubble ?? Theme.resolvedSecondaryBubbleColor(preset: preset, variant: variant) : nil,
      outgoingBubble: showsBubbles
        ? look?.bubble.bottom ?? Theme.resolvedColor(role: .bubble, preset: preset, variant: variant) : nil,
      isSelected: isSelected
    ) {
      settings.chatBackground = options
    }
  }

  private var customColor: some View {
    let isSelected = settings.chatBackground.paint == .custom
    return VStack(spacing: 4) {
      ColorPicker(
        ChatBackgroundPaint.custom.title,
        selection: Binding { Color(nsColor: settings.chatBackground.customColor.nsColor) } set: { color in
          var options = settings.chatBackground
          options.customColor = ThemeColorValue(
            nsColor: NSColor(color), appearance: colorScheme.themeVariant.nsAppearance
          )
          options.paint = .custom
          settings.chatBackground = options
        },
        supportsOpacity: false
      )
      .labelsHidden()
      .frame(width: ChatBackgroundTile.size.width, height: ChatBackgroundTile.size.height)
      .background(
        isSelected ? Color(nsColor: settings.chatBackground.customColor.nsColor) : Color.primary.opacity(0.06),
        in: ChatBackgroundTile.shape
      )
      .modifier(ChatBackgroundTileRing(isSelected: isSelected))
      ChatBackgroundTileTitle(text: ChatBackgroundPaint.custom.title, isSelected: isSelected)
    }
  }
}

/// A bubble's fill in a settings preview, for where in the window it would be.
enum PreviewBubbleFill {
  static func style(isOutgoing: Bool, position: ClosedRange<Double>, colorScheme: ColorScheme) -> AnyShapeStyle {
    let fill = isOutgoing ? Theme.messageBubblePrimaryBgColor : Theme.messageBubbleSecondaryBgColor
    let gradient = Theme.messageBubbleGradient(
      appearance: colorScheme.themeVariant.nsAppearance, outgoing: isOutgoing
    )
    guard case let .colors(top, bottom) = gradient else { return AnyShapeStyle(Color(nsColor: fill)) }
    let ends = [position.lowerBound, position.upperBound].map { fraction in
      Color(nsColor: top.blended(withFraction: fraction, of: bottom) ?? bottom)
    }
    return AnyShapeStyle(LinearGradient(colors: ends, startPoint: .top, endPoint: .bottom))
  }
}

private struct ChatBackgroundTile: View {
  static let size = CGSize(width: 68, height: 50)
  static var shape: RoundedRectangle { RoundedRectangle(cornerRadius: 8, style: .continuous) }

  let title: String
  let look: ChatBackgroundLook?
  let incomingBubble: ThemeColorValue?
  let outgoingBubble: ThemeColorValue?
  let isSelected: Bool
  let select: () -> Void

  @Environment(\.displayScale) private var displayScale
  @State private var picture: CGImage?

  var body: some View {
    Button(action: select) {
      VStack(spacing: 4) {
        Color(nsColor: Theme.windowContentBackgroundColor)
          .overlay {
            if look != nil, let picture {
              Image(decorative: picture, scale: displayScale).resizable().scaledToFill()
            }
          }
          .overlay(alignment: .bottom) { bubbles }
          .frame(width: Self.size.width, height: Self.size.height)
          .clipShape(Self.shape)
          .modifier(ChatBackgroundTileRing(isSelected: isSelected))
        ChatBackgroundTileTitle(text: title, isSelected: isSelected)
      }
      .contentShape(.rect)
    }
    .buttonStyle(.plain)
    .accessibilityLabel(title)
    .accessibilityAddTraits(isSelected ? .isSelected : [])
    .task(id: look) {
      guard let look else { return }
      let scale = displayScale
      let drawn = await Task.detached(priority: .userInitiated) { look.thumbnail(size: Self.size, scale: scale) }.value
      if !Task.isCancelled { picture = drawn }
    }
  }

  @ViewBuilder private var bubbles: some View {
    if let incomingBubble, let outgoingBubble {
      VStack(spacing: 3) {
        Capsule()
          .fill(Color(nsColor: incomingBubble.nsColor))
          .frame(width: 28, height: 9)
          .frame(maxWidth: .infinity, alignment: .leading)
        Capsule()
          .fill(Color(nsColor: outgoingBubble.nsColor))
          .frame(width: 32, height: 9)
          .frame(maxWidth: .infinity, alignment: .trailing)
      }
      .padding(6)
    }
  }
}

private struct ChatBackgroundTileTitle: View {
  let text: String
  let isSelected: Bool

  var body: some View {
    Text(text)
      .font(.caption)
      .fontWeight(isSelected ? .semibold : .regular)
      .foregroundStyle(isSelected ? .primary : .secondary)
      .lineLimit(1)
      .minimumScaleFactor(0.75)
      .frame(width: ChatBackgroundTile.size.width)
  }
}

private struct ChatBackgroundTileRing: ViewModifier {
  let isSelected: Bool

  func body(content: Content) -> some View {
    content.overlay {
      ChatBackgroundTile.shape
        .strokeBorder(
          isSelected ? Color(nsColor: Theme.accentColor) : Color.primary.opacity(0.12), lineWidth: isSelected ? 2.5 : 0.5
        )
    }
  }
}

extension ColorScheme {
  var themeVariant: ThemeAppearanceVariant { self == .dark ? .dark : .light }
}
