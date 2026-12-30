import InlineTheme
import PhotosUI
import SwiftUI

/// Appearance › Chat Background: the chat as it will look, then what goes behind it.
struct ChatBackgroundSettingsView: View {
  @EnvironmentObject private var themeManager: ThemeManager
  @Environment(\.colorScheme) private var colorScheme
  @State private var pickedPhoto: PhotosPickerItem?
  @State private var photoFailed = false

  var body: some View {
    let options = themeManager.background

    GeometryReader { screen in
      ScrollView {
        VStack(spacing: 20) {
          preview
            .padding(.horizontal, 16)

          row(ChatBackgroundRowTitle.pattern, selected: options.paint == .photo ? nil : options.symbols) {
            ForEach(ChatBackgroundSymbols.allCases) { symbols in
              tile(symbols.title, isSelected: options.paint != .photo && options.symbols == symbols) {
                $0.symbols = symbols
                if $0.paint == .photo { $0.paint = .none }
              }
              .id(symbols)
            }
          }

          row(ChatBackgroundRowTitle.gradient, selected: options.paint) {
            ForEach(ChatBackgroundPaint.gradients) { paint in
              tile(paint.title, showsBubbles: true, isSelected: options.paint == paint) { $0.paint = paint }
                .id(paint)
            }
          }

          row(ChatBackgroundRowTitle.solid, selected: options.paint) {
            ForEach([.none] + ChatBackgroundPaint.colors) { paint in
              tile(paint.title, showsBubbles: true, isSelected: options.paint == paint) { $0.paint = paint }
                .id(paint)
            }
            customColor
              .id(ChatBackgroundPaint.custom)
          }
        }
        .padding(.top, 8)
        .padding(.bottom, 16)
        // Everything fits one screen: the preview takes what the choices leave.
        .frame(minHeight: screen.size.height)
      }
    }
    .background(Color(.systemGroupedBackground))
    .navigationTitle("Chat Background")
    .navigationBarTitleDisplayMode(.inline)
    .toolbar {
      ToolbarItem(placement: .topBarTrailing) {
        PhotosPicker(selection: $pickedPhoto, matching: .images) {
          Label("Choose Photo", systemImage: "photo.badge.plus")
        }
      }
    }
    .task(id: pickedPhoto) { await keepPickedPhoto() }
    .alert("This photo can’t be used", isPresented: $photoFailed) {} message: {
      Text("Try another one.")
    }
  }

  private func keepPickedPhoto() async {
    guard let picked = pickedPhoto else { return }
    let data = try? await picked.loadTransferable(type: Data.self)
    guard !Task.isCancelled else { return }
    // From here the photo before it is gone, so this one is taken even if the page closes meanwhile.
    let photo = await Task.detached(priority: .userInitiated) { data.flatMap(ChatBackgroundPhotos.keep) }.value
    if !Task.isCancelled { pickedPhoto = nil }
    guard let photo else { photoFailed = true; return }
    themeManager.background.photo = photo
    themeManager.background.paint = .photo
  }

  // MARK: - Preview

  private var preview: some View {
    let snapshot = themeManager.snapshot(variant: ThemeAppearanceVariant(colorScheme: colorScheme))
    let shape = RoundedRectangle(cornerRadius: 24, style: .continuous)
    return VStack(spacing: 8) {
      message("Did the new build go out?", snapshot, side: .leading, at: 0.1 ... 0.25)
      message("Yes, this morning.", snapshot, side: .trailing, at: 0.3 ... 0.45)
      message("Nice, trying it now", snapshot, side: .leading, at: 0.55 ... 0.7)
      message("Tell me what you think", snapshot, side: .trailing, at: 0.8 ... 1)
    }
    .padding(.horizontal, 12)
    .padding(.vertical, 20)
    .frame(maxWidth: .infinity, maxHeight: 420)
    .background {
      Color(snapshot.chatCanvas.uiColor)
      ChatBackgroundPreview(look: snapshot.background)
    }
    .clipShape(shape)
    .overlay { shape.strokeBorder(Color.primary.opacity(0.08), lineWidth: 0.5) }
    .accessibilityElement(children: .ignore)
    .accessibilityLabel("Preview")
  }

  private func message(
    _ text: LocalizedStringKey, _ snapshot: IOSThemeSnapshot, side: MessageBubbleTailSide, at place: ClosedRange<Double>
  ) -> some View {
    let isOutgoing = side == .trailing
    return ThemePreviewMessage(
      text: text,
      font: .body,
      base: isOutgoing ? snapshot.outgoingBubble : snapshot.incomingBubble,
      colors: isOutgoing ? snapshot.background?.bubble : nil,
      textColor: isOutgoing ? ThemeColorValue(rgb: 0xFFFFFF) : snapshot.incomingText,
      lighting: isOutgoing ? snapshot.outgoingLighting : snapshot.incomingLighting,
      side: side,
      viewportRange: place
    )
  }

  // MARK: - Choices

  private func row<ID: Hashable>(
    _ title: String, selected: ID?, @ViewBuilder tiles: @escaping () -> some View
  ) -> some View {
    VStack(alignment: .leading, spacing: 8) {
      Text(title)
        .font(.headline)
        .padding(.horizontal, 20)
        .accessibilityAddTraits(.isHeader)
      ScrollViewReader { reader in
        ScrollView(.horizontal, showsIndicators: false) {
          HStack(alignment: .top, spacing: 10) { tiles() }
            .padding(.horizontal, 16)
        }
        .onAppear { if let selected { reader.scrollTo(selected, anchor: .center) } }
      }
    }
  }

  private func tile(
    _ title: String, showsBubbles: Bool = false, isSelected: Bool, choose: @escaping (inout ChatBackgroundOptions) -> Void
  ) -> some View {
    // Each tile shows what a tap gives.
    var options = themeManager.background
    choose(&options)
    return ChatBackgroundTile(
      title: title,
      snapshot: .resolve(
        preset: themeManager.selectedPreset, variant: ThemeAppearanceVariant(colorScheme: colorScheme), background: options
      ),
      showsBubbles: showsBubbles,
      isSelected: isSelected
    ) {
      guard !isSelected else { return }
      themeManager.background = options
      UIImpactFeedbackGenerator(style: .light).impactOccurred()
    }
  }

  private var customColor: some View {
    let isSelected = themeManager.background.paint == .custom
    return VStack(spacing: 5) {
      ColorPicker(
        ChatBackgroundPaint.custom.title,
        selection: Binding { Color(themeManager.background.customColor.uiColor) } set: { color in
          var options = themeManager.background
          options.customColor = ThemeColorValue(uiColor: UIColor(color))
          options.paint = .custom
          themeManager.background = options
        },
        supportsOpacity: false
      )
      .labelsHidden()
      .frame(width: ChatBackgroundTile.size.width, height: ChatBackgroundTile.size.height)
      .background(
        isSelected ? Color(themeManager.background.customColor.uiColor) : Color(.tertiarySystemFill),
        in: ChatBackgroundTile.shape
      )
      .modifier(ChatBackgroundTileRing(isSelected: isSelected))
      ChatBackgroundTileTitle(text: ChatBackgroundPaint.custom.title, isSelected: isSelected)
    }
  }
}

private struct ChatBackgroundTile: View {
  static let size = CGSize(width: 74, height: 92)
  static var shape: RoundedRectangle { RoundedRectangle(cornerRadius: 14, style: .continuous) }

  let title: String
  let snapshot: IOSThemeSnapshot
  let showsBubbles: Bool
  let isSelected: Bool
  let select: () -> Void

  @Environment(\.displayScale) private var displayScale
  @State private var picture: CGImage?

  var body: some View {
    Button(action: select) {
      VStack(spacing: 5) {
        Color(snapshot.chatCanvas.uiColor)
          .overlay {
            if snapshot.background != nil, let picture {
              Image(decorative: picture, scale: displayScale).resizable().scaledToFill()
            }
          }
          .overlay(alignment: .bottom) { if showsBubbles { bubbles } }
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
    .task(id: snapshot.background) {
      guard let look = snapshot.background else { return }
      let scale = displayScale
      let drawn = await Task.detached(priority: .userInitiated) { look.thumbnail(size: Self.size, scale: scale) }.value
      if !Task.isCancelled { picture = drawn }
    }
  }

  private var bubbles: some View {
    VStack(spacing: 5) {
      Capsule()
        .fill(Color(snapshot.incomingBubble.uiColor))
        .frame(width: 34, height: 13)
        .frame(maxWidth: .infinity, alignment: .leading)
      Capsule()
        .fill(Color(snapshot.outgoingBubble.uiColor))
        .frame(width: 40, height: 13)
        .frame(maxWidth: .infinity, alignment: .trailing)
    }
    .padding(8)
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
        .strokeBorder(isSelected ? AnyShapeStyle(.tint) : AnyShapeStyle(Color.primary.opacity(0.1)), lineWidth: isSelected ? 3 : 0.5)
    }
  }
}

#Preview("Chat Background") {
  NavigationStack {
    ChatBackgroundSettingsView()
  }
  .environmentObject(ThemeManager.shared)
}
