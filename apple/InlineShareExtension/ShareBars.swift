import InlineShare
import InlineSharedSnapshot
import SwiftUI

/// Who it goes to, the message and Send, once a chat is chosen.
struct ShareComposerBar: View {
  let chats: ShareChats
  let picked: [SharedChat]
  let notices: [String]
  let canSend: Bool
  @Binding var caption: String
  let onRemove: (SharedChat) -> Void
  let onSend: () -> Void

  var body: some View {
    VStack(alignment: .leading, spacing: 0) {
      if !notices.isEmpty {
        Label(notices.joined(separator: " "), systemImage: "exclamationmark.triangle.fill")
          .font(.caption)
          .foregroundStyle(.orange)
          .lineLimit(3)
          .padding(.horizontal, 16)
          .padding(.top, 8)
          .transition(.opacity.combined(with: .move(edge: .bottom)))
      }

      SharePickedChats(chats: chats, picked: picked, onRemove: onRemove)

      ShareMessageField(caption: $caption, canSend: canSend, onSend: onSend)
        .padding(.horizontal, 16)
    }
    .padding(.bottom, 8)
    .animation(.snappy(duration: 0.18, extraBounce: 0), value: notices)
  }
}

/// The picked chats in the order they were picked, on one line. Tapping one takes it off.
private struct SharePickedChats: View {
  let chats: ShareChats
  let picked: [SharedChat]
  let onRemove: (SharedChat) -> Void

  @State private var overflows = false

  var body: some View {
    ScrollViewReader { row in
      ScrollView(.horizontal) {
        HStack(spacing: 6) {
          ForEach(picked, id: \.id) { chat in
            Button { onRemove(chat) } label: { pill(chat) }
              .buttonStyle(.plain)
              .accessibilityLabel("Remove \(chats.title(of: chat))")
              .transition(.scale(scale: 0.8).combined(with: .opacity))
          }
        }
      }
      .contentMargins(.horizontal, 16, for: .scrollContent)
      .scrollIndicators(.hidden)
      .scrollBounceBehavior(.basedOnSize, axes: .horizontal)
      // Keeps the newest name in view, also when the bar comes back after a search.
      .defaultScrollAnchor(.trailing, for: .initialOffset)
      .defaultScrollAnchor(.trailing, for: .sizeChanges)
      .onScrollGeometryChange(for: Bool.self) { $0.contentSize.width > $0.visibleRect.width } action: { overflows = $1 }
      // The anchors leave a row alone that was scrolled by hand. A row that only now stops fitting
      // is left to them: scrolling it here does nothing yet and turns them off.
      .onChange(of: picked.map(\.id)) { [overflows] old, new in
        guard overflows, new.count > old.count, let newest = new.last else { return }
        withAnimation(.snappy(duration: 0.2, extraBounce: 0)) { row.scrollTo(newest, anchor: .trailing) }
      }
      .fixedSize(horizontal: false, vertical: true)
    }
  }

  private func pill(_ chat: SharedChat) -> some View {
    HStack(spacing: 6) {
      ShareAvatarView(chat: chat, title: chats.title(of: chat), user: chats.user(of: chat), size: 24)
      LimitedWidth(160) {
        Text(chats.shortTitle(of: chat))
          .font(.subheadline.weight(.medium))
          .foregroundStyle(.primary)
          .lineLimit(1)
      }
      Image(systemName: "xmark")
        .font(.system(size: 9, weight: .bold))
        .foregroundStyle(.secondary)
    }
    .padding(.leading, 4)
    .padding(.trailing, 10)
    .frame(minHeight: 32)
    .background(Color.accentColor.opacity(0.14), in: .capsule)
    // The pill is small, but a finger gets the space above and below it too.
    .padding(.vertical, 6)
    .contentShape(.rect)
  }
}

/// As wide as its content, up to a limit. A flexible frame takes the limit even around a short name.
private struct LimitedWidth: Layout {
  let limit: CGFloat

  init(_ limit: CGFloat) { self.limit = limit }

  func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache _: inout ()) -> CGSize {
    subviews.first?.sizeThatFits(ProposedViewSize(width: min(limit, proposal.width ?? limit), height: nil)) ?? .zero
  }

  func placeSubviews(in bounds: CGRect, proposal _: ProposedViewSize, subviews: Subviews, cache _: inout ()) {
    subviews.first?.place(at: bounds.origin, proposal: ProposedViewSize(bounds.size))
  }
}

struct ShareSearchBar: View {
  @Binding var text: String
  let onCancel: () -> Void

  @FocusState private var isFocused: Bool

  var body: some View {
    HStack(spacing: 12) {
      searchField

      Button("Cancel") {
        isFocused = false
        Task { @MainActor in
          try? await Task.sleep(for: .milliseconds(160))
          onCancel()
        }
      }
      .buttonStyle(.plain)
    }
    .padding(.horizontal, 16)
    .padding(.vertical, 8)
    .task {
      do {
        try await Task.sleep(for: .milliseconds(200))
      } catch {
        return
      }
      isFocused = true
    }
  }

  @ViewBuilder
  private var searchField: some View {
    if #available(iOS 26.0, *) {
      fieldContent
        .glassEffect(.regular.interactive(), in: .rect(cornerRadius: 22))
    } else {
      fieldContent
        .background(Color(uiColor: .secondarySystemFill), in: .rect(cornerRadius: 22))
    }
  }

  private var fieldContent: some View {
    HStack(spacing: 9) {
      Image(systemName: "magnifyingglass")
        .font(.body.weight(.medium))
        .foregroundStyle(.secondary)

      TextField("Search chats", text: $text)
        .textFieldStyle(.plain)
        .font(.body)
        .submitLabel(.search)
        .focused($isFocused)
        .accessibilityLabel("Search chats")
    }
    .padding(.leading, 14)
    .padding(.trailing, text.isEmpty ? 14 : 44)
    .padding(.vertical, 8)
    .frame(minHeight: 44)
    .overlay(alignment: .trailing) {
      if !text.isEmpty {
        // The icon is small, but a finger gets the whole end of the field.
        Button { text = "" } label: {
          Image(systemName: "xmark.circle.fill")
            .font(.system(size: 17, weight: .semibold))
            .foregroundStyle(.tertiary)
            .frame(width: 44, height: 44)
            .contentShape(.rect)
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Clear search")
      }
    }
  }
}

/// The message, with Send at its end as in the app's chats.
private struct ShareMessageField: View {
  @Binding var caption: String
  let canSend: Bool
  let onSend: () -> Void

  @FocusState private var isFocused: Bool

  @ViewBuilder
  var body: some View {
    if #available(iOS 26.0, *) {
      field
        .glassEffect(.regular.interactive(), in: .rect(cornerRadius: 22))
    } else {
      field
        .background {
          RoundedRectangle(cornerRadius: 22, style: .continuous)
            .fill(Color(uiColor: .secondarySystemFill))
            .overlay {
              RoundedRectangle(cornerRadius: 22, style: .continuous)
                .strokeBorder(
                  isFocused ? Color.accentColor.opacity(0.3) : Color.secondary.opacity(0.12),
                  lineWidth: 1
                )
            }
        }
    }
  }

  private var field: some View {
    TextField("Write a message", text: $caption, axis: .vertical)
      .textFieldStyle(.plain)
      .font(.body)
      .lineLimit(1 ... 4)
      .focused($isFocused)
      .textInputAutocapitalization(.sentences)
      .autocorrectionDisabled(false)
      .accessibilityLabel("Write a message")
      .padding(.leading, 14)
      .padding(.trailing, 46)
      .padding(.vertical, 8)
      .frame(minHeight: 44)
      .overlay(alignment: .bottomTrailing) { sendButton }
  }

  private var sendButton: some View {
    Button(action: onSend) {
      Image(systemName: "arrow.up")
        .font(.system(size: 14, weight: .bold))
        .foregroundStyle(.white)
        .frame(width: 32, height: 32)
        .background(Color.accentColor, in: .circle)
        .frame(width: 44, height: 44)
        .contentShape(.rect)
    }
    .buttonStyle(.plain)
    .disabled(!canSend)
    .accessibilityLabel("Send")
  }
}
