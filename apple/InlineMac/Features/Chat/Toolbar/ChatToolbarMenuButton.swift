import Auth
import AppKit
import Combine
import GRDB
import InlineKit
import RealtimeV2
import SwiftUI
import Translation

/// What chat info adds to the chat's More menu when it shows the same menu
/// from its own toolbar.
struct ChatInfoMenuExtras {
  var managesBot = false
  var isTranslationEnabled = false
  var onToggleTranslation: () -> Void = {}
  var onTranslationOptions: () -> Void = {}
  var onBotSettings: () -> Void = {}
}

struct ChatToolbarMenuButton: View {
  let peer: Peer
  let dependencies: AppDependencies
  /// Set when chat info hosts this menu: it hides Chat Info and Rename (chat
  /// info has Edit) and adds translation and bot settings. IDs stay behind
  /// Developer Mode, as in the chat's own menu.
  var chatInfo: ChatInfoMenuExtras? = nil

  @Environment(\.realtimeV2) private var realtimeV2

  @ObservedObject private var settings = AppSettings.shared
  @AppStorage(DeveloperMode.key) private var developerMode = false
  @StateObject private var modelHost: PeerBoundObject<ChatToolbarMenuModel>
  @State private var showRenameSheet = false
  @State private var showMoveToSpaceSheet = false
  @State private var showMoveOutConfirm = false
  @State private var showClearHistorySheet = false
  @State private var pendingAutoDeletePeriod: Int?
  @State private var pendingDestructiveAction: ChatDestructiveAction?
  @State private var loadHistoryTask: Task<Void, Never>?
  @State private var transcriptTask: Task<Void, Never>?
  @State private var pendingTranscript: ChatTranscriptExport?
  @State private var showTranscriptScope = false
  /// Translation for the chat's own menu; chat info passes its own.
  @State private var isTranslationEnabled = false

  init(peer: Peer, dependencies: AppDependencies, chatInfo: ChatInfoMenuExtras? = nil) {
    self.peer = peer
    self.dependencies = dependencies
    self.chatInfo = chatInfo
    _modelHost = StateObject(wrappedValue: PeerBoundObject(
      peer: peer,
      model: ChatToolbarMenuModel(peer: peer, db: dependencies.database)
    ))
  }

  private var model: ChatToolbarMenuModel {
    modelHost.model(for: peer) { ChatToolbarMenuModel(peer: $0, db: dependencies.database) }
  }

  var body: some View {
    let model = model
    Menu {
      if let chatInfo {
        if chatInfo.managesBot {
          Button("Bot Settings…", systemImage: "gearshape") {
            chatInfo.onBotSettings()
          }
          Divider()
        }
      } else {
        Button("Chat Info", systemImage: "info.circle") {
          openChatInfo()
        }

        Divider()
      }

      Button("Copy Link", systemImage: "link") {
        ChatMenuActions.copyLink(for: peer)
      }

      if developerMode {
        switch peer {
        case let .user(id):
          Button("Copy User ID", systemImage: "number") {
            DeveloperIDs.copy(id, label: String(localized: "User ID"))
          }
        case let .thread(id):
          Button("Copy Chat ID", systemImage: "number") {
            DeveloperIDs.copy(id, label: String(localized: "Chat ID"))
          }
        }
      }

      Divider()

      if peer.isThread, model.state.canRename, chatInfo == nil {
        Button("Rename Chat...", systemImage: "pencil") {
          showRenameSheet = true
        }
      }

      if peer.isThread {
        if model.state.chatSpaceId != nil {
          Button("Move Out of Space...", systemImage: "tray.and.arrow.up") {
            showMoveOutConfirm = true
          }
        } else {
          Button("Move to Space...", systemImage: "tray.and.arrow.down") {
            showMoveToSpaceSheet = true
          }
        }
      }

      if peer.isThread, model.state.isChatListHidden {
        Button("Show in All Chats", systemImage: "bubble.left.and.bubble.right") {
          keepInChatList()
        }
      }

      if settings.sidebarAsInbox,
         !(model.state.isOpen && model.state.isArchived == false && model.state.isChatListHidden == false) {
        Button("Keep in Sidebar", systemImage: "sidebar.left") {
          openInSidebar()
        }
      }

      // Temporarily hidden while manual history loading is not part of the chat menu.
      // if loadHistoryTask == nil {
      //   Button("Load chat history", systemImage: "arrow.down.circle") {
      //     loadLast1000Messages()
      //   }
      // }

      Divider()

      if model.state.canPin {
        Button(
          model.state.isPinned ? "Unpin" : "Pin",
          systemImage: model.state.isPinned ? "pin.slash.fill" : "pin.fill"
        ) {
          ChatMenuActions.togglePin(
            peer: peer,
            isPinned: model.state.isPinned,
            spaceID: dependencies.activeSpaceId
          )
        }
      }

      Button(
        model.state.isArchived ? "Unarchive" : "Archive",
        systemImage: "archivebox.fill"
      ) {
        ChatMenuActions.toggleArchive(
          peer: peer,
          isArchived: model.state.isArchived,
          spaceID: dependencies.activeSpaceId,
          dependencies: dependencies
        )
      }

      // Every chat can turn translation on here, whether or not the toolbar shows the button.
      Divider()
      Toggle(isOn: translationBinding) {
        Label("Translate", systemImage: "translate")
      }
      if let chatInfo {
        Button("Translation Options…", systemImage: "globe") {
          chatInfo.onTranslationOptions()
        }
      }

      historySection(model.state)
    } label: {
      Label("More", systemImage: "ellipsis")
        .labelStyle(.iconOnly)
    }
    .menuIndicator(.hidden)
    .tint(.primary)
    .accessibilityLabel("More")
    .help("More")
    .sheet(isPresented: $showRenameSheet) {
      RenameChatSheet(peer: peer)
    }
    .sheet(isPresented: $showMoveToSpaceSheet) {
      if let chatId = peer.asThreadId() {
        MoveThreadToSpaceSheet(chatId: chatId, nav2: dependencies.nav2, nav3: dependencies.nav3)
      }
    }
    .sheet(isPresented: $showClearHistorySheet) {
      ClearChatHistorySheet(
        peer: peer,
        chatTitle: model.state.title,
        spaceId: model.state.canClearSpaceHistory ? model.state.chatSpaceId : nil
      )
    }
    .confirmationDialog(
      "Move this thread out of the space?",
      isPresented: $showMoveOutConfirm,
      titleVisibility: .visible
    ) {
      Button("Move to Home") {
        moveThreadToHome()
      }
      Button("Cancel", role: .cancel) {}
    }
    .confirmationDialog(
      "How much should be copied?",
      isPresented: $showTranscriptScope,
      titleVisibility: .visible
    ) {
      if let pendingTranscript {
        Button {
          copyTranscript(pendingTranscript)
        } label: {
          Text("Copy Latest \(pendingTranscript.messageCount) Messages")
        }
        Button("Copy Entire Chat") {
          prepareEntireTranscript(startingWith: pendingTranscript)
        }
      }
      Button("Cancel", role: .cancel) {}
    } message: {
      Text("This chat has more messages than the default transcript.")
    }
    .modifier(AutoDeleteConfirmation(pending: $pendingAutoDeletePeriod) { period in
      setAutoDelete(period, scheduled: true)
    })
    .alert(
      pendingDestructiveAction?.confirmationTitle(chatTitle: model.state.title) ?? String(localized: "Confirm"),
      isPresented: destructiveConfirmationPresented,
      presenting: pendingDestructiveAction
    ) { action in
      Button("Cancel", role: .cancel) {
        pendingDestructiveAction = nil
      }

      Button(action.shortTitle, role: .destructive) {
        performDestructiveAction(action)
      }
    } message: { action in
      Text(action.confirmationMessage(chatTitle: model.state.title))
    }
    .onChange(of: peer) { _, _ in
      // A stable route keeps this menu for the next chat; nothing started here carries over.
      cancelHistoryLoad()
      transcriptTask?.cancel()
      transcriptTask = nil
      pendingTranscript = nil
      showTranscriptScope = false
      showRenameSheet = false
      showMoveToSpaceSheet = false
      showMoveOutConfirm = false
      showClearHistorySheet = false
      pendingAutoDeletePeriod = nil
      pendingDestructiveAction = nil
      isTranslationEnabled = TranslationState.shared.isTranslationEnabled(for: peer)
    }
    .onAppear {
      isTranslationEnabled = TranslationState.shared.isTranslationEnabled(for: peer)
    }
    .onReceive(TranslationState.shared.subject) { changedPeer, enabled in
      if changedPeer == peer { isTranslationEnabled = enabled }
    }
    .onDisappear {
      cancelHistoryLoad()
      transcriptTask?.cancel()
    }
  }

  private var translationBinding: Binding<Bool> {
    if let chatInfo {
      return Binding(get: { chatInfo.isTranslationEnabled }, set: { _ in chatInfo.onToggleTranslation() })
    }
    return Binding(
      get: { isTranslationEnabled },
      set: { TranslationState.shared.setTranslationEnabled($0, for: peer) }
    )
  }

  /// Auto-delete, Delete History and the chat's destructive action (leave, delete).
  @ViewBuilder
  private func historySection(_ state: ChatToolbarMenuState) -> some View {
    if state.canClearHistory || state.destructiveAction != nil {
      Divider()

      if state.canClearHistory {
        if let chatId = state.chatId {
          autoDeleteMenu(chatId: chatId, current: state.autoDeletePeriod)
        }

        Button(role: .destructive) {
          showClearHistorySheet = true
        } label: {
          Label("Delete History...", systemImage: "trash")
        }
      }

      if let destructiveAction = state.destructiveAction {
        Button(destructiveAction.title, systemImage: destructiveAction.systemImage, role: .destructive) {
          pendingDestructiveAction = destructiveAction
        }
      }
    }
  }

  private var destructiveConfirmationPresented: Binding<Bool> {
    Binding {
      pendingDestructiveAction != nil
    } set: { isPresented in
      if isPresented == false {
        pendingDestructiveAction = nil
      }
    }
  }

  private func openChatInfo() {
    dependencies.openChatInfo(peer: peer)
  }

  @MainActor
  private func prepareTranscript() {
    guard transcriptTask == nil else { return }
    transcriptTask = Task(priority: .userInitiated) { @MainActor in
      defer { transcriptTask = nil }
      ToastCenter.shared.showLoading("Preparing…")

      do {
        let transcript = try await ChatTranscriptExporter.latest(peer: peer, realtime: realtimeV2)
        try Task.checkCancellation()
        ToastCenter.shared.dismiss()

        if transcript.hasMore {
          pendingTranscript = transcript
          showTranscriptScope = true
        } else {
          copyTranscript(transcript)
        }
      } catch is CancellationError {
        ToastCenter.shared.dismiss()
      } catch {
        ToastCenter.shared.dismiss()
        ToastCenter.shared.showError(String(localized: "Failed to prepare transcript"))
      }
    }
  }

  @MainActor
  private func prepareEntireTranscript(startingWith latest: ChatTranscriptExport) {
    guard transcriptTask == nil else { return }
    transcriptTask = Task(priority: .userInitiated) { @MainActor in
      defer { transcriptTask = nil }
      ToastCenter.shared.showLoading("Preparing…")

      do {
        let transcript = try await ChatTranscriptExporter.all(
          peer: peer,
          startingWith: latest,
          realtime: realtimeV2
        )
        try Task.checkCancellation()
        ToastCenter.shared.dismiss()
        copyTranscript(transcript)
      } catch is CancellationError {
        ToastCenter.shared.dismiss()
      } catch {
        ToastCenter.shared.dismiss()
        ToastCenter.shared.showError(String(localized: "Failed to prepare transcript"))
      }
    }
  }

  @MainActor
  private func copyTranscript(_ transcript: ChatTranscriptExport) {
    let pasteboard = NSPasteboard.general
    let previousString = pasteboard.string(forType: .string)
    pasteboard.clearContents()
    guard pasteboard.setString(transcript.markdown, forType: .string) else {
      if let previousString {
        pasteboard.setString(previousString, forType: .string)
      }
      ToastCenter.shared.showError(String(localized: "Failed to copy transcript"))
      return
    }
    pendingTranscript = nil
    ToastCenter.shared.showSuccess(String(localized: "Copied as Markdown"))
  }

  private func keepInChatList() {
    Task(priority: .userInitiated) {
      do {
        _ = try await realtimeV2.send(.showInChatList(peerId: peer))
      } catch {
        await MainActor.run {
          ToastCenter.shared.showError(String(localized: "Couldn’t show in All Chats"))
        }
      }
    }
  }

  private func openInSidebar() {
    ChatMenuActions.openInSidebar(peer: peer)
  }

  @MainActor
  private func loadLast1000Messages() {
    guard loadHistoryTask == nil else { return }

    let targetMessageCount = 1_000
    let batchSize: Int32 = 100

    loadHistoryTask = Task(priority: .userInitiated) { @MainActor in
      defer {
        loadHistoryTask = nil
      }

      ToastCenter.shared.showLoading(
        loadingHistoryMessage(loaded: 0, target: targetMessageCount),
        actionTitle: String(localized: "Cancel"),
        action: { cancelHistoryLoad() }
      )

      do {
        let loadedMessages = try await fetchHistoryInBatches(
          targetCount: targetMessageCount,
          batchSize: batchSize
        )
        try Task.checkCancellation()

        ToastCenter.shared.dismiss()
        if loadedMessages > 0 {
          ToastCenter.shared.showSuccess(String(localized: "Loaded \(loadedMessages) messages"))
        } else {
          ToastCenter.shared.showSuccess(String(localized: "No older messages to load"))
        }
      } catch is CancellationError {
        ToastCenter.shared.dismiss()
        ToastCenter.shared.showSuccess(String(localized: "History loading canceled"))
      } catch {
        ToastCenter.shared.dismiss()
        ToastCenter.shared.showError(String(localized: "Failed to load chat history"))
      }
    }
  }

  @MainActor
  private func cancelHistoryLoad() {
    loadHistoryTask?.cancel()
  }

  @MainActor
  private func fetchHistoryInBatches(targetCount: Int, batchSize: Int32) async throws -> Int {
    var loadedCount = 0
    var offsetID: Int64?
    var previousOldestMessageID: Int64?

    while loadedCount < targetCount {
      try Task.checkCancellation()

      let remaining = targetCount - loadedCount
      let requestedLimit = Int32(min(Int(batchSize), remaining))
      guard requestedLimit > 0 else { break }

      let rpcResult = try await realtimeV2.send(
        .getChatHistory(peer: peer, offsetID: offsetID, limit: requestedLimit)
      )
      try Task.checkCancellation()

      guard let rpcResult, case let .getChatHistory(result) = rpcResult else {
        throw ChatToolbarMenuError.invalidHistoryResponse
      }

      let batchMessages = result.messages
      guard batchMessages.isEmpty == false else { break }

      loadedCount += batchMessages.count

      ToastCenter.shared.showLoading(
        loadingHistoryMessage(loaded: min(loadedCount, targetCount), target: targetCount),
        actionTitle: String(localized: "Cancel"),
        action: { cancelHistoryLoad() }
      )

      guard let oldestMessageID = batchMessages.last?.id else { break }
      if let previousOldestMessageID, oldestMessageID >= previousOldestMessageID {
        break
      }

      previousOldestMessageID = oldestMessageID
      offsetID = oldestMessageID

      if batchMessages.count < Int(requestedLimit) {
        break
      }
    }

    return min(loadedCount, targetCount)
  }

  private func loadingHistoryMessage(loaded: Int, target: Int) -> String {
    String(localized: "Loading chat history... \(loaded)/\(target)")
  }

  private func moveThreadToHome() {
    guard let chatId = peer.asThreadId() else { return }
    showMoveOutConfirm = false

    Task(priority: .userInitiated) {
      await MainActor.run {
        ToastCenter.shared.showLoading("Moving thread...")
      }

      do {
        _ = try await realtimeV2.send(.moveThread(chatID: chatId, spaceID: nil))
        await MainActor.run {
          ToastCenter.shared.dismiss()
          ToastCenter.shared.showSuccess(String(localized: "Moved to Home"))
        }

        await MainActor.run {
          dependencies.requestOpenChatInHome(peer: peer)
        }
      } catch {
        await MainActor.run {
          ToastCenter.shared.dismiss()
          ToastCenter.shared.showError(String(localized: "Failed to move thread"))
        }
      }
    }
  }

  @MainActor
  private func performDestructiveAction(_ action: ChatDestructiveAction) {
    pendingDestructiveAction = nil
    ChatDestructiveActionRunner.perform(action, peer: peer, dependencies: dependencies) {
      dependencies.nav2?.navigate(to: .empty)
      dependencies.nav3?.open(.empty)
      dependencies.nav.open(.empty)
    }
  }
}

@MainActor
private final class ChatToolbarMenuModel: ObservableObject {
  @Published private(set) var state = ChatToolbarMenuState()

  private let peer: Peer
  private let db: AppDatabase
  private var stateCancellable: AnyCancellable?

  init(peer: Peer, db: AppDatabase) {
    self.peer = peer
    self.db = db
    bindState()
  }

  deinit {
    stateCancellable?.cancel()
  }

  private func bindState() {
    let peer = peer
    let currentUserId = Auth.shared.getCurrentUserId()

    db.warnIfInMemoryDatabaseForObservation("ChatToolbarMenuModel.state")
    stateCancellable = ValueObservation
      .tracking { db in
        let dialog = try Dialog.fetchOne(db, id: Dialog.getDialogId(peerId: peer))
        let chat = try peer.asThreadId().map { try Chat.fetchOne(db, id: $0) } ?? nil
        // Auto-delete needs a DM's chat row too; the other items keep reading threads only.
        let autoDeleteChat: Chat? = try chat ?? peer.asUserId().map { try Chat.filter(Column("peerUserId") == $0).fetchOne(db) } ?? nil

        return try ChatToolbarMenuState(
          dialog: dialog,
          chat: chat,
          autoDeleteChat: autoDeleteChat,
          peer: peer,
          currentUserId: currentUserId,
          db: db
        )
      }
      // Fetched on a reader, delivered on the main queue (the hop to main already deferred the value; `.immediate`
      // only made the main thread fetch it, and wait for a reader, at each chat open).
      .publisher(in: db.dbWriter, scheduling: .async(onQueue: .main))
      .sink(
        receiveCompletion: { _ in },
        receiveValue: { [weak self] state in
          guard self?.state != state else { return }
          self?.state = state
        }
      )
  }
}

private struct ChatToolbarMenuState: Equatable {
  var isPinned = false
  var canPin = true
  var isArchived = false
  var isChatListHidden = false
  var isOpen = false
  var canRename = false
  var canClearHistory = false
  var canClearSpaceHistory = false
  var chatId: Int64?
  /// Seconds; nil when off.
  var autoDeletePeriod: Int?
  var chatSpaceId: Int64?
  var title = "Chat"
  var destructiveAction: ChatDestructiveAction?

  init() {}

  init(
    dialog: Dialog?,
    chat: Chat?,
    autoDeleteChat: Chat?,
    peer: Peer,
    currentUserId: Int64?,
    db: Database
  ) throws {
    isPinned = dialog?.pinned ?? false
    canPin = isPinned || dialog?.folderId == nil
    isArchived = dialog?.archived ?? false
    isChatListHidden = dialog?.chatListHidden == true
    isOpen = dialog?.open == true
    chatId = autoDeleteChat?.id
    autoDeletePeriod = autoDeleteChat?.autoDeletePeriod
    chatSpaceId = chat?.spaceId
    title = chat?.humanReadableTitle ?? "Chat"
    destructiveAction = ChatDestructiveActionResolver.action(
      peer: peer,
      chat: chat,
      currentUserId: currentUserId
    )
    canRename = try Self.resolveCanRename(
      chat: chat,
      peer: peer,
      currentUserId: currentUserId,
      db: db
    )
    canClearHistory = try Self.resolveCanClearHistory(
      chat: chat,
      peer: peer,
      currentUserId: currentUserId,
      db: db
    )
    canClearSpaceHistory = try Self.resolveCanClearSpaceHistory(
      chat: chat,
      currentUserId: currentUserId,
      db: db
    )
  }

  private static func resolveCanRename(
    chat _: Chat?,
    peer: Peer,
    currentUserId: Int64?,
    db: Database
  ) throws -> Bool {
    try ChatRenamePermission.canRename(peer: peer, currentUserId: currentUserId, db: db)
  }

  private static func resolveCanClearHistory(
    chat: Chat?,
    peer: Peer,
    currentUserId: Int64?,
    db: Database
  ) throws -> Bool {
    guard let currentUserId else { return false }

    if peer.isPrivate {
      return true
    }

    guard peer.isThread, let chat, chat.type == .thread else {
      return false
    }

    if chat.createdBy == currentUserId {
      return true
    }

    guard let spaceId = chat.spaceId else {
      return false
    }

    let member = try Member
      .filter(Member.Columns.spaceId == spaceId)
      .filter(Member.Columns.userId == currentUserId)
      .fetchOne(db)

    return member?.role == .admin || member?.role == .owner
  }

  private static func resolveCanClearSpaceHistory(
    chat: Chat?,
    currentUserId: Int64?,
    db: Database
  ) throws -> Bool {
    guard let currentUserId, let spaceId = chat?.spaceId else { return false }

    let member = try Member
      .filter(Member.Columns.spaceId == spaceId)
      .filter(Member.Columns.userId == currentUserId)
      .fetchOne(db)

    return member?.role == .admin || member?.role == .owner
  }
}

private enum ChatToolbarMenuError: Error {
  case invalidHistoryResponse
}

private struct ClearChatHistorySheet: View {
  let peer: Peer
  let chatTitle: String
  let spaceId: Int64?

  @Environment(\.dismiss) private var dismiss
  @State private var range: ClearChatHistoryRange = .keep(90)
  @State private var customDays = 90
  @State private var deleteReplyThreads = false
  @State private var clearSpace = false
  @State private var isSubmitting = false
  @State private var showClearConfirmation = false

  var body: some View {
    VStack(alignment: .leading, spacing: 16) {
      VStack(alignment: .leading, spacing: 4) {
        Text("Delete History for Everyone")
          .font(.headline)
        Text(chatTitle)
          .font(.subheadline)
          .foregroundStyle(.secondary)
          .lineLimit(1)
      }

      Picker("Range", selection: $range) {
        ForEach(ClearChatHistoryRange.allCases) { range in
          Text(range.title).tag(range)
        }
      }
      .pickerStyle(.radioGroup)

      if range == .custom {
        Stepper("Keep last \(customDays) days", value: $customDays, in: 1 ... 36_500)
      }

      Toggle("Delete reply threads", isOn: $deleteReplyThreads)

      if spaceId != nil {
        Toggle("Clear all chats in this space", isOn: $clearSpace)
      }

      HStack {
        Spacer()
        Button("Cancel") {
          dismiss()
        }
        .keyboardShortcut(.defaultAction)

        Button("Delete", role: .destructive) {
          showClearConfirmation = true
        }
        .disabled(isSubmitting)
      }
    }
    .padding(20)
    .frame(width: 360)
    .alert("Delete history for everyone?", isPresented: $showClearConfirmation) {
      Button("Cancel", role: .cancel) {}
        .keyboardShortcut(.defaultAction)

      Button("Delete History", role: .destructive) {
        clearHistory()
      }
    } message: {
      Text(clearConfirmationMessage)
    }
  }

  private var keepLastDays: Int32 {
    switch range {
    case .all:
      0
    case let .keep(days):
      Int32(days)
    case .custom:
      Int32(customDays)
    }
  }

  private var clearConfirmationMessage: String {
    let days = keepLastDays
    return switch (clearSpace && spaceId != nil, days == 0) {
    case (true, true):
      String(localized: "This will delete all history from all chats in this space for everyone. You will have 5 seconds to undo before it starts.")
    case (true, false):
      String(localized: "This will delete history older than \(days) days from all chats in this space for everyone. You will have 5 seconds to undo before it starts.")
    case (false, true):
      String(localized: "This will delete all history from this chat for everyone. You will have 5 seconds to undo before it starts.")
    case (false, false):
      String(localized: "This will delete history older than \(days) days from this chat for everyone. You will have 5 seconds to undo before it starts.")
    }
  }

  @MainActor
  private func clearHistory() {
    guard !isSubmitting else { return }
    let selectedKeepLastDays = keepLastDays
    let shouldDeleteReplyThreads = deleteReplyThreads
    let selectedSpaceId = clearSpace ? spaceId : nil
    isSubmitting = true

    DelayedDestructiveActionScheduler.shared.commitAll()
    let token = DelayedDestructiveActionScheduler.shared.schedule(
      onPerforming: {
        ToastCenter.shared.showLoading("Deleting history...")
      },
      action: {
        if let selectedSpaceId {
          _ = try await Api.realtime.send(.clearChatHistory(
            spaceId: selectedSpaceId,
            keepLastDays: selectedKeepLastDays,
            deleteReplyThreads: shouldDeleteReplyThreads
          ))
        } else {
          _ = try await Api.realtime.send(.clearChatHistory(
            peerId: peer,
            keepLastDays: selectedKeepLastDays,
            deleteReplyThreads: shouldDeleteReplyThreads
          ))
        }
      },
      onSuccess: {
        ToastCenter.shared.showSuccess(String(localized: "History deleted"))
      },
      onFailure: { _ in
        ToastCenter.shared.showError(String(localized: "Failed to delete history"))
      }
    )

    ToastCenter.shared.showUndoCountdown("Deleting history") {
      if DelayedDestructiveActionScheduler.shared.cancel(token) {
        ToastCenter.shared.showSuccess(String(localized: "Delete history canceled"))
      }
    }
    dismiss()
  }
}

private enum ClearChatHistoryRange: Hashable, Identifiable, CaseIterable {
  case all
  case keep(Int)
  case custom

  static let allCases: [ClearChatHistoryRange] = [
    .keep(90),
    .keep(7),
    .keep(30),
    .all,
    .custom,
  ]

  var id: String {
    switch self {
    case .all:
      "all"
    case let .keep(days):
      "keep-\(days)"
    case .custom:
      "custom"
    }
  }

  var title: String {
    switch self {
    case .all:
      String(localized: "All history")
    case let .keep(days):
      String(localized: "Keep last \(days) days")
    case .custom:
      String(localized: "Custom")
    }
  }
}

// MARK: - Auto-delete

extension ChatToolbarMenuButton {
  /// Off and the presets, plus a custom period another client set, with the current one checked.
  @ViewBuilder
  func autoDeleteMenu(chatId: Int64, current: Int?) -> some View {
    let currentPeriod = current ?? 0
    let periods = [0] + ChatAutoDelete.presets + (
      currentPeriod > 0 && !ChatAutoDelete.presets.contains(currentPeriod) ? [currentPeriod] : []
    )
    Menu {
      Picker("Auto-Delete Messages", selection: Binding(
        get: { currentPeriod },
        set: { selectAutoDelete($0, current: current) }
      )) {
        ForEach(periods, id: \.self) { period in
          Text(ChatAutoDelete.menuTitle(period)).tag(period)
        }
      }
      .pickerStyle(.inline)
      .labelsHidden()

      Section {
        Text(ChatAutoDelete.explanation)
      }
    } label: {
      Label(
        current.map { "Auto-Delete: \(ChatAutoDelete.label($0))" } ?? "Auto-Delete",
        systemImage: "timer"
      )
    }
  }

  private func selectAutoDelete(_ period: Int, current: Int?) {
    guard period != (current ?? 0) else { return }
    if ChatAutoDelete.needsConfirmation(from: current, to: period) {
      pendingAutoDeletePeriod = period
    } else {
      setAutoDelete(period, scheduled: false)
    }
  }

  /// Turning it on or shortening it deletes history, so it gets Delete History's undo countdown.
  @MainActor
  func setAutoDelete(_ period: Int, scheduled: Bool) {
    let state = model.state
    guard let chatId = state.chatId else { return }
    let peer = peer
    let previous = state.autoDeletePeriod
    let send: @MainActor @Sendable () async throws -> Void = {
      _ = try await Api.realtime.send(.setChatAutoDelete(
        peerId: peer,
        chatId: chatId,
        period: Int32(period),
        previousPeriod: previous
      ))
    }

    guard scheduled else {
      Task { @MainActor in
        do {
          try await send()
        } catch {
          ToastCenter.shared.showError(String(localized: "Failed to change auto-delete"))
        }
      }
      return
    }

    DelayedDestructiveActionScheduler.shared.commitAll()
    let token = DelayedDestructiveActionScheduler.shared.schedule(
      action: send,
      onSuccess: {
        ToastCenter.shared.showSuccess(String(localized: "Messages auto-delete after \(ChatAutoDelete.label(period))"))
      },
      onFailure: { _ in
        ToastCenter.shared.showError(String(localized: "Failed to turn on auto-delete"))
      }
    )

    ToastCenter.shared.showUndoCountdown("Turning on auto-delete") {
      if DelayedDestructiveActionScheduler.shared.cancel(token) {
        ToastCenter.shared.showSuccess(String(localized: "Auto-delete canceled"))
      }
    }
  }
}

/// Delete History's confirmation, for turning auto-delete on or shortening it.
private struct AutoDeleteConfirmation: ViewModifier {
  @Binding var pending: Int?
  let onConfirm: (Int) -> Void

  func body(content: Content) -> some View {
    content
      .alert(
        pending.map(ChatAutoDelete.confirmationTitle) ?? String(localized: "Auto-Delete"),
        isPresented: Binding(get: { pending != nil }, set: { if !$0 { pending = nil } }),
        presenting: pending
      ) { period in
        Button("Cancel", role: .cancel) {
          pending = nil
        }
        Button("Turn On", role: .destructive) {
          pending = nil
          onConfirm(period)
        }
      } message: { period in
        Text(ChatAutoDelete.confirmationMessage(period))
      }
      #if DEBUG
      .task {
        if let period = ChatAutoDelete.debugConfirmationPeriod {
          try? await Task.sleep(for: .seconds(1))
          pending = period
        }
      }
      #endif
  }
}
