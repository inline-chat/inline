import InlineShare
import InlineSharedSnapshot
import SwiftUI
import UIKit

/// Pick chats, add a message, send. The chats are there on the first frame; what is being shared
/// is read, prepared and uploaded behind them.
struct ShareView: View {
  struct SendRequest {
    var caption: String
    var chats: [SharedChat]
    /// Goes on without the file that failed last time.
    var withoutFailedFile = false
    /// Called with the chats that have everything.
    var onDelivered: (Set<Int64>) -> Void
  }

  @Bindable var model: ShareModel
  let chats: ShareChats?
  let onSend: (SendRequest) -> Void
  let onCancel: () -> Void

  @State private var searchText = ""
  @State private var isSearching = false
  /// In the order they were picked.
  @State private var selected: [Int64]
  @State private var caption = ""

  init(
    model: ShareModel,
    chats: ShareChats?,
    suggestedConversation: String?,
    onSend: @escaping (SendRequest) -> Void,
    onCancel: @escaping () -> Void
  ) {
    self.model = model
    self.chats = chats
    self.onSend = onSend
    self.onCancel = onCancel
    let suggested = suggestedConversation.flatMap { chats?.chat(forConversation: $0)?.id }
    _selected = State(initialValue: suggested.map { [$0] } ?? [])
  }

  private var isPicking: Bool {
    chats != nil && model.isSignedOut != true && model.content?.isEmpty != true && model.phase == .choosing
  }

  var body: some View {
    NavigationStack {
      content
        .toolbarTitleDisplayMode(.inline)
        .toolbar {
          ToolbarItem(placement: .cancellationAction) {
            Button(action: onCancel) {
              Label("Cancel", systemImage: "xmark")
                .labelStyle(.iconOnly)
            }
            .accessibilityLabel("Cancel")
          }

          ToolbarItem(placement: .principal) {
            VStack(spacing: 1) {
              Text("Send to")
                .font(.headline)
                .foregroundStyle(.primary)
              Text(model.content?.summary ?? String(localized: "Share to Inline"))
                .font(.caption)
                .foregroundStyle(.secondary)
                .lineLimit(1)
            }
            .frame(maxWidth: 220)
          }

          if isPicking, !isSearching {
            ToolbarItem(placement: .primaryAction) {
              Button {
                withAnimation(.easeInOut(duration: 0.18)) { isSearching = true }
              } label: {
                Label("Search", systemImage: "magnifyingglass")
                  .labelStyle(.iconOnly)
              }
              .accessibilityLabel("Search chats")
            }
          }
        }
    }
    .sensoryFeedback(.success, trigger: model.phase) { _, phase in phase == .sent }
    .alert(
      model.failure?.title ?? "",
      isPresented: Binding(get: { model.failure != nil }, set: { if !$0 { model.failure = nil } }),
      presenting: model.failure
    ) { failure in
      if failure.canRetry { Button("Try Again") { send() } }
      if failure.canLeaveFileOut { Button("Send Without It") { send(withoutFailedFile: true) } }
      if failure.canRetry || failure.canLeaveFileOut {
        Button("Cancel", role: .cancel) {}
      } else {
        Button("OK", role: .cancel) {}
      }
    } message: { failure in
      Text(failure.message)
    }
  }

  @ViewBuilder
  private var content: some View {
    if let chats, model.isSignedOut != true {
      if model.phase != .choosing {
        ShareDeliveryView(progress: model.progress, chatCount: selected.count, isComplete: model.phase == .sent)
      } else if model.content?.isEmpty == true {
        ContentUnavailableView(
          "Nothing to Share",
          systemImage: "tray",
          description: Text("Choose text, media, a link, or a file and try again.")
        )
      } else {
        ShareChatPicker(
          model: model,
          chats: chats,
          searchText: $searchText,
          isSearching: $isSearching,
          selected: $selected,
          caption: $caption,
          onSend: { send() }
        )
      }
    } else if model.isSignedOut == true {
      ContentUnavailableView(
        "Sign In Required",
        systemImage: "person.crop.circle",
        description: Text("Open Inline and sign in, then share again.")
      )
    } else if model.isSignedOut == false {
      // The app hasn't written its chats yet, or an update changed how.
      ContentUnavailableView(
        "No Chats Available",
        systemImage: "bubble.left.and.bubble.right",
        description: Text("Open Inline to load your chats, then share again.")
      )
    }
  }

  private func send(withoutFailedFile: Bool = false) {
    guard let chats else { return }
    onSend(SendRequest(
      caption: caption,
      chats: chats.chats(selected),
      withoutFailedFile: withoutFailedFile,
      // After a partial failure, what stays chosen is what is still missing.
      onDelivered: { delivered in if model.phase != .sent { selected.removeAll { delivered.contains($0) } } }
    ))
  }
}

private struct ShareChatPicker: View {
  let model: ShareModel
  let chats: ShareChats
  @Binding var searchText: String
  @Binding var isSearching: Bool
  @Binding var selected: [Int64]
  @Binding var caption: String
  let onSend: () -> Void

  /// Chats chosen by searching, in that order. They move to the top of the list.
  @State private var found: [Int64] = []

  private static let top = "top"

  var body: some View {
    // A plain background is part of the bar, so it moves with it. The system's scroll edge effect
    // jumps to where the keyboard will end and blurs the chats in between. It reaches down behind
    // the keyboard, which would otherwise show the chats through it.
    ScrollViewReader { scroll in
      list
        .safeAreaInset(edge: .bottom, spacing: 0) {
          bar
            .background { Color(uiColor: .systemBackground).padding(.bottom, -600) }
            .overlay(alignment: .top) { Divider() }
        }
        .onChange(of: found) { scroll.scrollTo(Self.top, anchor: .top) }
    }
  }

  @ViewBuilder
  private var bar: some View {
    if isSearching {
      ShareSearchBar(text: $searchText) {
        searchText = ""
        withAnimation(.easeInOut(duration: 0.18)) { isSearching = false }
      }
      .transition(.opacity)
    } else if !selected.isEmpty {
      ShareComposerBar(
        chats: chats,
        picked: chats.chats(selected),
        notices: model.notices,
        canSend: model.canSend,
        caption: $caption,
        onRemove: { toggle($0) },
        onSend: onSend
      )
      .transition(.opacity)
    }
  }

  private var list: some View {
    let picked = Set(selected)
    let visible = chats.matching(searchText, selected: picked, found: found)
    return List {
      if !isSearching {
        SharePreview(model: model)
          .id(Self.top)
          .listRowSeparator(.hidden)
          .listRowInsets(EdgeInsets(top: 2, leading: 0, bottom: 4, trailing: 0))
      }

      if visible.isEmpty {
        empty
          .frame(maxWidth: .infinity, minHeight: 240)
          .listRowSeparator(.hidden)
      }

      ForEach(visible, id: \.id) { chat in
        Button {
          toggle(chat)
        } label: {
          ShareDestinationRow(
            chat: chat,
            title: chats.title(of: chat),
            user: chats.user(of: chat),
            isSelected: picked.contains(chat.id)
          )
        }
        .buttonStyle(.plain)
        .listRowSeparator(.hidden)
        .listRowInsets(EdgeInsets(top: 0, leading: 16, bottom: 0, trailing: 16))
      }
    }
    .listStyle(.plain)
    // The rows set their own height; the system's minimum is taller.
    .environment(\.defaultMinListRowHeight, 0)
    .scrollDismissesKeyboard(.interactively)
  }

  @ViewBuilder
  private var empty: some View {
    if searchText.isEmpty {
      ContentUnavailableView("No Chats Available", systemImage: "bubble.left.and.bubble.right")
    } else {
      ContentUnavailableView.search(text: searchText)
    }
  }

  private func toggle(_ chat: SharedChat) {
    UIImpactFeedbackGenerator(style: .light).impactOccurred()
    withAnimation(.snappy(duration: 0.16, extraBounce: 0)) {
      if let index = selected.firstIndex(of: chat.id) {
        selected.remove(at: index)
        return
      }
      selected.append(chat.id)
      // A chat found by searching is ready to send to, and Send is where the search field was.
      if isSearching {
        found = found.filter { $0 != chat.id } + [chat.id]
        searchText = ""
        isSearching = false
      }
    }
  }
}

private extension ShareContent {
  /// "3 photos", or a count of everything when it is mixed.
  var summary: String {
    let photos = count(of: .photo), videos = count(of: .video), documents = count(of: .document)
    let text = texts.isEmpty ? 0 : 1
    switch (photos, videos, documents, links.count, text) {
    case (1..., 0, 0, 0, 0): return String(localized: "\(photos) photos")
    case (0, 1..., 0, 0, 0): return String(localized: "\(videos) videos")
    case (0, 0, 1..., 0, 0): return String(localized: "\(documents) files")
    // A page usually comes with its title.
    case (0, 0, 0, 1..., _): return String(localized: "\(links.count) links")
    case (0, 0, 0, 0, 1): return String(localized: "Message")
    default: return String(localized: "\(files.count + links.count + text) items")
    }
  }
}
