import SwiftUI

/// The message and Send, once a chat is chosen.
struct ShareComposerBar: View {
  let notices: [String]
  let canSend: Bool
  @Binding var caption: String
  let onSend: () -> Void

  var body: some View {
    VStack(alignment: .leading, spacing: 10) {
      if !notices.isEmpty {
        Label(notices.joined(separator: " "), systemImage: "exclamationmark.triangle.fill")
          .font(.caption)
          .foregroundStyle(.orange)
          .lineLimit(3)
          .transition(.opacity.combined(with: .move(edge: .bottom)))
      }

      ShareCommentField(caption: $caption)
      ShareSendButton(isEnabled: canSend, action: onSend)
    }
    .padding(.horizontal, 16)
    .padding(.top, 8)
    .padding(.bottom, 8)
    .animation(.snappy(duration: 0.18, extraBounce: 0), value: notices)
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
        .glassEffect(.regular.interactive(), in: .rect(cornerRadius: 24))
    } else {
      fieldContent
        .background(Color(uiColor: .secondarySystemFill), in: .rect(cornerRadius: 24))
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
    }
    .padding(.leading, 14)
    .padding(.trailing, text.isEmpty ? 14 : 44)
    .padding(.vertical, 10)
    .frame(minHeight: 48)
    .overlay(alignment: .trailing) {
      if !text.isEmpty {
        ShareClearButton("Clear search") { text = "" }
      }
    }
  }
}

private struct ShareCommentField: View {
  @Binding var caption: String
  @FocusState private var isFocused: Bool

  @ViewBuilder
  var body: some View {
    if #available(iOS 26.0, *) {
      field
        .glassEffect(.regular.interactive(), in: .rect(cornerRadius: 24))
    } else {
      field
        .background {
          RoundedRectangle(cornerRadius: 24, style: .continuous)
            .fill(Color(uiColor: .secondarySystemFill))
            .overlay {
              RoundedRectangle(cornerRadius: 24, style: .continuous)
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
      .padding(.leading, 13)
      .padding(.trailing, caption.isEmpty ? 14 : 42)
      .padding(.vertical, 9)
      .frame(minHeight: 48)
      .overlay(alignment: .bottomTrailing) {
        if !caption.isEmpty {
          ShareClearButton("Clear comment") {
            withAnimation(.snappy(duration: 0.14, extraBounce: 0)) { caption = "" }
          }
          .transition(.scale(scale: 0.8).combined(with: .opacity))
        }
      }
      .animation(.snappy(duration: 0.16, extraBounce: 0), value: caption.isEmpty)
  }
}

/// The icon is small, but a finger gets the whole end of the field.
private struct ShareClearButton: View {
  let label: LocalizedStringKey
  let action: () -> Void

  init(_ label: LocalizedStringKey, action: @escaping () -> Void) {
    self.label = label
    self.action = action
  }

  var body: some View {
    Button(action: action) {
      Image(systemName: "xmark.circle.fill")
        .font(.system(size: 17, weight: .semibold))
        .foregroundStyle(.tertiary)
        .frame(width: 44, height: 48)
        .contentShape(.rect)
    }
    .buttonStyle(.plain)
    .accessibilityLabel(label)
  }
}

private struct ShareSendButton: View {
  let isEnabled: Bool
  let action: () -> Void

  @ViewBuilder
  var body: some View {
    if #available(iOS 26.0, *) {
      button
        .buttonStyle(.glassProminent)
    } else {
      button
        .buttonStyle(.borderedProminent)
        .clipShape(.capsule)
    }
  }

  private var button: some View {
    Button(action: action) {
      Text("Send")
        .frame(maxWidth: .infinity)
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
    }
    .font(.body.weight(.semibold))
    .disabled(!isEnabled)
  }
}
