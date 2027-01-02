import SwiftUI

/// How a page moves within its sheet and out of it.
struct StickerSheetControls: Equatable {
  /// Off on the first page.
  var canGoBack = false
  var back: () -> Void = {}
  var close: () -> Void = {}

  /// What the actions do never changes while a sheet is open.
  static func == (left: Self, right: Self) -> Bool { left.canGoBack == right.canGoBack }
}

extension EnvironmentValues {
  @Entry var stickerSheet = StickerSheetControls()
}

/// The button that finishes a page.
struct StickerPageAction {
  let title: LocalizedStringKey
  var isEnabled = true
  var isRunning = false
  /// How far along it is, where that is known.
  var progress: Double?
  let perform: () -> Void
}

/// A page's title and buttons: in the navigation bar on iPhone, around the page on Mac.
struct StickerPageLayout<Page: View, Accessory: View>: View {
  let title: String
  /// The Telegram pack this page's stickers came from. Only shown here on Mac.
  var original: URL?
  var action: StickerPageAction?
  /// Given on pages that are finished or given up. Other pages have a Done button.
  var cancel: (() -> Void)?
  @ViewBuilder let accessory: Accessory
  @ViewBuilder let page: Page

  @Environment(\.stickerSheet) private var sheet

  var body: some View {
    #if os(macOS)
    VStack(spacing: 0) {
      ZStack {
        VStack(spacing: 1) {
          Text(title).font(.headline).lineLimit(1)
          if let original { StickerPackCredit(original: original) }
        }
        .padding(.horizontal, 48)
        HStack {
          if sheet.canGoBack, cancel == nil {
            Button("Back", systemImage: "chevron.backward", action: sheet.back)
              .keyboardShortcut("[", modifiers: .command)
          }
          Spacer()
          accessory
        }
        .labelStyle(.iconOnly)
        .buttonStyle(.borderless)
        .menuStyle(.borderlessButton)
        .menuIndicator(.hidden)
        .fixedSize(horizontal: false, vertical: true)
      }
      .padding(.horizontal, 16)
      .frame(height: 48)
      page.frame(maxWidth: .infinity, maxHeight: .infinity)
      Divider()
      HStack {
        Spacer()
        if let cancel {
          Button("Cancel", action: cancel).keyboardShortcut(.cancelAction)
        } else {
          Button("Done", action: sheet.close).keyboardShortcut(.cancelAction)
        }
        if let action { actionButton(action).keyboardShortcut(.defaultAction) }
      }
      .padding(16)
    }
    #else
    page
      .navigationTitle(title)
      .navigationBarTitleDisplayMode(.inline)
      .navigationBarBackButtonHidden(cancel != nil)
      .toolbar {
        ToolbarItem(placement: .topBarTrailing) { accessory }
        if let cancel { ToolbarItem(placement: .cancellationAction) { Button("Cancel", action: cancel) } }
        ToolbarItem(placement: .confirmationAction) {
          if let action { actionButton(action) } else { Button("Done", action: sheet.close) }
        }
      }
    #endif
  }

  @ViewBuilder private func actionButton(_ action: StickerPageAction) -> some View {
    if action.isRunning {
      Group {
        if let progress = action.progress { ProgressView(value: progress) } else { ProgressView() }
      }
      .progressViewStyle(.circular)
      .controlSize(.small)
    } else {
      Button(action.title, action: action.perform).disabled(!action.isEnabled)
    }
  }
}

extension StickerPageLayout where Accessory == EmptyView {
  init(title: String, action: StickerPageAction? = nil, cancel: (() -> Void)? = nil, @ViewBuilder page: () -> Page) {
    self.init(title: title, action: action, cancel: cancel, accessory: { EmptyView() }, page: page)
  }
}

/// Says a pack came from Telegram and opens the original there.
struct StickerPackCredit: View {
  let original: URL

  var body: some View {
    Link(destination: original) {
      HStack(spacing: 3) {
        Text("From Telegram")
        Image(systemName: "arrow.up.forward").imageScale(.small).accessibilityHidden(true)
      }
      #if os(iOS)
      .frame(minHeight: 44)
      #endif
      .contentShape(.rect)
    }
    .font(.subheadline)
    .foregroundStyle(.secondary)
    #if os(macOS)
    .pointerStyle(.link)
    #endif
  }
}

/// In place of a page that couldn't be loaded.
struct StickerLoadFailure: View {
  let message: String
  let retry: () -> Void

  var body: some View {
    ContentUnavailableView {
      Label("Can’t Show Stickers", systemImage: "face.dashed")
    } description: {
      Text(message)
    } actions: {
      Button("Try Again", action: retry)
    }
  }
}
