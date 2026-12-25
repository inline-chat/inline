import AppKit
import GRDB
import InlineKit
import InlineMacUI
import InlineSearch
import InlineUI
import Logger
import Observation
import SwiftUI
import os.signpost

enum QuickSearchLayout {
  static let defaultWidth: CGFloat = 510
  static let maximumWidth: CGFloat = 510
  static let rowHeight: CGFloat = Theme.sidebarItemHeight
  static let rowSpacing: CGFloat = 1
  static let rowInnerPadding: CGFloat = 4
  static let sectionHeaderHeight: CGFloat = 22
  static let sectionSpacing: CGFloat = 8
  static let searchBarHeight: CGFloat = 36
  static let contentHorizontalPadding: CGFloat = 10
  static let contentVerticalPadding: CGFloat = 10
  static let searchHeaderVerticalPadding: CGFloat = 6
  static let searchHeaderHeight: CGFloat = searchBarHeight + (searchHeaderVerticalPadding * 2)
  static let listContentHorizontalInset: CGFloat = contentHorizontalPadding
  static let listContentTopInset: CGFloat = contentVerticalPadding
  static let listContentBottomInset: CGFloat = contentVerticalPadding
  static let separatorHeight: CGFloat = 1
  static let searchBarTextInset: CGFloat = 6
  static let cornerRadius: CGFloat = 14
  static let iconSize: CGFloat = 24
  static let iconContainerSize: CGFloat = 28
  static let iconTextSpacing: CGFloat = Theme.sidebarIconSpacing
  static let itemTextSpacing: CGFloat = 6
}

private func quickSearchUserTitle(_ user: ApiUser) -> String {
  let name = [user.firstName, user.lastName]
    .compactMap { $0?.trimmingCharacters(in: .whitespacesAndNewlines) }
    .filter { $0.isEmpty == false }
    .joined(separator: " ")
  return name.isEmpty ? user.anyName : name
}

fileprivate enum QuickSearchLocalItem: Identifiable, Hashable {
  case chat(InlineSearchChatResult)
  case knownUser(User)
  case remoteUser(ApiUser)
  case space(Space)
  case command(QuickSearchCommand)
  case registeredCommand(CommandBarItem)
  case createThread(title: String, spaceId: Int64, spaceName: String?)
  case message(InlineSearchMessageResult)
  case filter(MessageSearchFilter, avatar: QuickSearchFilterAvatar?)

  var id: String {
    switch self {
      case let .chat(result):
        if case let .user(id) = result.peer {
          "user-\(id)"
        } else {
          result.id
        }
      case let .knownUser(user):
        "user-\(user.id)"
      case let .remoteUser(user):
        "user-\(user.id)"
      case let .space(space):
        "space-\(space.id)"
      case let .command(command):
        "command-\(command.id)"
      case let .registeredCommand(item):
        "registered-command-\(item.id)"
      case let .createThread(title, spaceId, _):
        "create-thread-\(spaceId)-\(title.lowercased())"
      case let .message(result):
        result.id
      case let .filter(filter, _):
        "filter-\(String(describing: filter))"
    }
  }
}

/// Whose picture a suggested person or chat shows.
fileprivate enum QuickSearchFilterAvatar: Hashable {
  case chat(InlineSearchChatResult)
  case user(User)
}

fileprivate struct QuickSearchLocalSection: Identifiable, Hashable {
  enum Kind: String, Hashable {
    case filters
    case suggestions
    case chats
    case otherUsers
    case spaces
    case commands

    var title: String {
      switch self {
        case .filters: String(localized: "Filters")
        case .suggestions: String(localized: "Suggestions")
        case .chats: String(localized: "Chats")
        case .otherUsers: String(localized: "Other Users")
        case .spaces: String(localized: "Spaces")
        case .commands: String(localized: "Commands")
      }
    }
  }

  let kind: Kind
  let items: [QuickSearchLocalItem]

  var id: Kind { kind }
}

fileprivate struct QuickSearchRenderSnapshot {
  static let empty = QuickSearchRenderSnapshot(
    query: "",
    localSections: [],
    localResults: [],
    messageResults: [],
    isLoading: false,
    olderMessagesPage: nil,
    isLoadingOlderMessages: false,
    needsWords: false,
    errorDescription: nil
  )

  let query: String
  let localSections: [QuickSearchLocalSection]
  let localResults: [QuickSearchLocalItem]
  let messageResults: [QuickSearchLocalItem]
  let isLoading: Bool
  /// The page of older message hits to ask for at the end of the list; nil when there are none.
  let olderMessagesPage: Int?
  let isLoadingOlderMessages: Bool
  /// Filters are picked, but there is no word to search for yet.
  let needsWords: Bool
  let errorDescription: String?

  var resultIDs: [String] {
    localResults.map(\.id) + messageResults.map(\.id)
  }

}

fileprivate struct QuickSearchCommandContext: Equatable {
  var activePeer: Peer?
  var selectedSpaceId: Int64?
  var hasSelectedMessage: Bool

  init(activePeer: Peer? = nil, selectedSpaceId: Int64? = nil, hasSelectedMessage: Bool = false) {
    self.activePeer = activePeer
    self.selectedSpaceId = selectedSpaceId
    self.hasSelectedMessage = hasSelectedMessage
  }

  var hasOpenChat: Bool {
    activePeer != nil
  }

  var hasOpenThread: Bool {
    activePeer?.isThread == true
  }

  var hasSelectedSpace: Bool {
    selectedSpaceId != nil
  }
}

fileprivate enum QuickSearchCommandCondition: Hashable {
  case always
  case chatOpen
  case threadOpen
  case spaceSelected
  case messageSelected

  func isSatisfied(by context: QuickSearchCommandContext) -> Bool {
    switch self {
      case .always:
        true
      case .chatOpen:
        context.hasOpenChat
      case .threadOpen:
        context.hasOpenThread
      case .spaceSelected:
        context.hasSelectedSpace
      case .messageSelected:
        context.hasSelectedMessage
    }
  }
}

fileprivate enum QuickSearchCommand: String, CaseIterable, Identifiable, Hashable {
  case settings
#if SPARKLE
  case checkForUpdates
#endif
  case backHome
  case newThread
  case inviteToSpace
  case newSpace

  var id: String {
    rawValue
  }

  var title: String {
    switch self {
      case .settings:
        String(localized: "Settings")
#if SPARKLE
      case .checkForUpdates:
        String(localized: "Check for Updates…")
#endif
      case .backHome:
        String(localized: "Back to Home")
      case .newThread:
        String(localized: "New thread")
      case .inviteToSpace:
        String(localized: "Invite to space")
      case .newSpace:
        String(localized: "New space")
    }
  }

  var typeLabel: String {
    String(localized: "Command")
  }

  var symbol: String {
    switch self {
      case .settings:
        "gearshape"
#if SPARKLE
      case .checkForUpdates:
        "arrow.triangle.2.circlepath"
#endif
      case .backHome:
        "house"
      case .newThread:
        "bubble.left.and.bubble.right.fill"
      case .inviteToSpace:
        "person.badge.plus"
      case .newSpace:
        "square.stack.3d.up.fill"
    }
  }

  var keywords: [String] {
    switch self {
      case .settings:
        ["prefs", "preferences", "settings", "config", "configuration"]
#if SPARKLE
      case .checkForUpdates:
        ["check", "update", "updates", "upgrade", "version", "sparkle"]
#endif
      case .backHome:
        ["home", "back", "workspace", "space", "main"]
      case .newThread:
        ["new", "thread", "chat", "message", "conversation"]
      case .inviteToSpace:
        ["invite", "person", "people", "member", "members", "space", "team"]
      case .newSpace:
        ["new", "space", "workspace", "team"]
    }
  }

  var condition: QuickSearchCommandCondition {
    switch self {
      case .settings, .newThread, .newSpace:
        .always
#if SPARKLE
      case .checkForUpdates:
        .always
#endif
      case .backHome:
        .spaceSelected
      case .inviteToSpace:
        .spaceSelected
    }
  }

  func isAvailable(in context: QuickSearchCommandContext) -> Bool {
    condition.isSatisfied(by: context)
  }

  func isLikelyIntent(for query: String) -> Bool {
    let tokens = Self.tokens(from: query)
    guard tokens.isEmpty == false else { return false }

    func hasAny(_ values: Set<String>) -> Bool {
      tokens.contains { token in
        if values.contains(token) {
          return true
        }
        guard token.count >= 2 else { return false }
        return values.contains { $0.hasPrefix(token) }
      }
    }

    switch self {
      case .settings:
        return hasAny(["settings", "setting", "prefs", "pref", "preferences", "config", "configuration"])
#if SPARKLE
      case .checkForUpdates:
        return hasAny(["check", "update", "updates", "upgrade", "version", "sparkle"])
#endif
      case .backHome:
        return hasAny(["back", "home"])
      case .newThread:
        if hasAny(["new", "create", "compose"]) {
          return true
        }
        return tokens.contains("start") && hasAny(["thread", "chat", "message", "conversation"])
      case .inviteToSpace:
        return hasAny(["invite", "inviting"]) ||
          (hasAny(["add"]) && hasAny(["person", "people", "member", "members", "team"]))
      case .newSpace:
        return hasAny(["new", "create"])
    }
  }

  private static func tokens(from query: String) -> Set<String> {
    var values = Set<String>()
    var current = ""
    let normalized = query
      .folding(options: [.diacriticInsensitive, .caseInsensitive], locale: .current)
      .lowercased()

    for scalar in normalized.unicodeScalars {
      if CharacterSet.alphanumerics.contains(scalar) {
        current.unicodeScalars.append(scalar)
      } else if current.isEmpty == false {
        values.insert(current)
        current = ""
      }
    }

    if current.isEmpty == false {
      values.insert(current)
    }
    return values
  }
}

@MainActor
@Observable
final class QuickSearchViewModel {
  private(set) var query: String = ""
  private(set) var selectedResultID: String?
  /// Filters picked for the message search, in the order they were picked.
  private(set) var filters: [MessageSearchFilter] = []
  var focusToken: UUID = .init()
  fileprivate private(set) var renderSnapshot = QuickSearchRenderSnapshot.empty

  @ObservationIgnored private var localSections: [QuickSearchLocalSection] = []
  @ObservationIgnored private var localResults: [QuickSearchLocalItem] = []
  @ObservationIgnored private var messageResults: [QuickSearchLocalItem] = []
  @ObservationIgnored private var localMessages: [LocalMessageSearchResult] = []
  /// Nil until the account-wide search answers this query.
  @ObservationIgnored private var cloudMessagePage: CloudMessageSearchPage?
  @ObservationIgnored private var olderMessagesTask: Task<Void, Never>?
  @ObservationIgnored private var cloudMessagePageCount = 0
  /// The filter being typed: the list suggests what it can be instead of searching.
  @ObservationIgnored private var filterInput: MessageSearchFilterInput?

  @ObservationIgnored private let catalogService: CommandBarCatalogService
  @ObservationIgnored private let usageStore = QuickSearchUsageStore.shared
  @ObservationIgnored private let dependencies: AppDependencies
  @ObservationIgnored private weak var nav3: Nav3?
  @ObservationIgnored private weak var commandRegistry: CommandBarRegistry?
  @ObservationIgnored private var openSettings: (() -> Void)?
  @ObservationIgnored private var catalogProjection = InlineSearchChatProjection.empty
  @ObservationIgnored private var spaceResults: [Space] = []
  @ObservationIgnored private var commandContext = QuickSearchCommandContext()
  @ObservationIgnored private var activeSearchQuery = ""
  @ObservationIgnored private var searchGeneration: UInt64 = 0
  @ObservationIgnored private var localProjectionTask: Task<Void, Never>?
  @ObservationIgnored private var messageSearchTask: Task<Void, Never>?
  @ObservationIgnored private var cloudMessageSearchTask: Task<Void, Never>?
  @ObservationIgnored private var globalSearchTask: Task<Void, Never>?
  @ObservationIgnored private var localProjectionToken: UInt64 = 0
  @ObservationIgnored private var catalogPrewarmTask: Task<Void, Never>?
  @ObservationIgnored private var catalogInvalidationTask: Task<Void, Never>?
  @ObservationIgnored private var catalogRefreshTask: Task<Void, Never>?
  @ObservationIgnored private var appliedCatalogRevision: UInt64 = 0
  @ObservationIgnored private var isPresented = false
  @ObservationIgnored private var rawGlobalResults: [RankedGlobalUser] = []
  @ObservationIgnored private let performanceLog = OSLog(subsystem: "InlineMac", category: "PointsOfInterest")
  @ObservationIgnored private var activeLocalProjectionSignpost: OSSignpostID?
  private var isLocalSearchPending = false
  private var isMessageSearching = false
  private var isCloudMessageSearching = false
  private var isGlobalSearching = false
  private var searchError: Error?

  init(dependencies: AppDependencies) {
    self.dependencies = dependencies
    catalogService = dependencies.commandBarCatalog
    bindCommandContext()
    rebuildLocalResults()
    selectedResultID = nil
    runLocalProjection()
    prewarmCatalog()
  }

  deinit {
    localProjectionTask?.cancel()
    messageSearchTask?.cancel()
    cloudMessageSearchTask?.cancel()
    olderMessagesTask?.cancel()
    globalSearchTask?.cancel()
    catalogPrewarmTask?.cancel()
    catalogInvalidationTask?.cancel()
    catalogRefreshTask?.cancel()
  }

  func attach(
    nav3: Nav3,
    commandRegistry: CommandBarRegistry?,
    openSettings: @escaping () -> Void
  ) {
    if self.nav3 !== nav3 {
      self.nav3 = nav3
      bindCommandContext()
    }
    if self.commandRegistry !== commandRegistry {
      self.commandRegistry = commandRegistry
      bindCommandRegistry()
    }
    self.openSettings = openSettings
  }

  var isLoading: Bool {
    isLocalSearchPending ||
      isMessageSearching ||
      isCloudMessageSearching ||
      isGlobalSearching
  }

  var error: Error? {
    searchError
  }

  var selectedIndex: Int {
    guard let selectedResultID,
          let index = renderSnapshot.resultIDs.firstIndex(of: selectedResultID)
    else {
      return -1
    }
    return index
  }

  func updateQuery(_ value: String) {
    var text = Self.singleLineQuery(value)
    guard query != text else { return }
    let typedFilters = MessageSearchFilterInput.takeCompleted(from: &text)
    if !typedFilters.isEmpty {
      typedFilters.forEach(setFilter)
      // Taking the filter out of the field moves its caret.
      requestFocus()
    }
    selectedResultID = renderSnapshot.resultIDs.first
    query = text
    performSearch()
  }

  /// A search has one filter of each kind.
  private func setFilter(_ filter: MessageSearchFilter) {
    filters.removeAll { $0.key == filter.key }
    filters.append(filter)
  }

  /// Picks a filter in place of the one being typed.
  func addFilter(_ filter: MessageSearchFilter) {
    setFilter(filter)
    if let filterInput { query = filterInput.text }
    performSearch()
    requestFocus()
  }

  func removeFilter(_ key: MessageSearchFilter.Key) {
    guard filters.contains(where: { $0.key == key }) else { return }
    filters.removeAll { $0.key == key }
    performSearch()
    requestFocus()
  }

  /// Backspace before the first character: the last filter goes. False when there is none.
  func removeLastFilter() -> Bool {
    guard let last = filters.last else { return false }
    removeFilter(last.key)
    return true
  }

  /// Types a filter's name, so the list suggests people or chats for it.
  func beginFilter(_ key: MessageSearchFilter.Key) {
    let text = filterInput?.text ?? query
    updateQuery((text.isEmpty || text.hasSuffix(" ") ? text : text + " ") + key.rawValue + ":")
    requestFocus()
  }

  func performSearch() {
    search(suggestsFilters: true)
  }

  private func search(suggestsFilters: Bool) {
    let searchQuery = trimmedQuery
    searchGeneration &+= 1
    let generation = searchGeneration

    cancelEnrichmentTasks()
    activeSearchQuery = searchQuery
    catalogProjection = .empty
    spaceResults = []
    messageResults = []
    localMessages = []
    cloudMessagePage = nil
    cloudMessagePageCount = 0
    rawGlobalResults = []
    searchError = nil
    filterInput = suggestsFilters ? MessageSearchFilterInput(query) : nil
    runLocalProjection()

    guard filterInput == nil, InlineSearchMatcher.prepare(searchQuery) != nil else { return }
    searchMessages(query: searchQuery, generation: generation)
    searchCloudMessages(query: searchQuery, generation: generation)
    if filters.isEmpty {
      searchGlobalUsers(query: searchQuery, generation: generation)
    }
  }

  func requestFocus() {
    focusToken = UUID()
  }

  func setPresented(_ presented: Bool) {
    guard isPresented != presented else { return }
    isPresented = presented

    if presented {
      observeCatalogInvalidations()
    } else {
      catalogInvalidationTask?.cancel()
      catalogInvalidationTask = nil
      catalogRefreshTask?.cancel()
      catalogRefreshTask = nil
    }
  }

  func reset() {
    query = ""
    filters = []
    selectedResultID = nil
    performSearch()
  }

  func clampSelection() {
    let resultIDs = renderSnapshot.resultIDs
    guard resultIDs.isEmpty == false else {
      selectedResultID = nil
      return
    }
    if let selectedResultID, resultIDs.contains(selectedResultID) {
      return
    }
    selectedResultID = resultIDs[0]
  }

  func moveSelection(isForward: Bool) {
    let resultIDs = renderSnapshot.resultIDs
    guard resultIDs.isEmpty == false else { return }
    let currentIndex = selectedResultID.flatMap { resultIDs.firstIndex(of: $0) } ?? 0
    let nextIndex = isForward ? min(currentIndex + 1, resultIDs.count - 1) : max(currentIndex - 1, 0)
    selectedResultID = resultIDs[nextIndex]
  }

  func activateSelection() -> Bool {
    guard renderSnapshot.query == activeSearchQuery else { return false }
    let locals = renderSnapshot.localResults
    let messages = renderSnapshot.messageResults
    let total = locals.count + messages.count

    guard total > 0, selectedResultID != nil else { return false }
    let index = selectedIndex
    guard index >= 0 else { return false }
    if index < locals.count {
      return selectLocal(locals[index])
    }
    let messageIndex = index - locals.count
    guard messages.indices.contains(messageIndex) else { return false }
    return selectLocal(messages[messageIndex])
  }

  /// True when the search is done with; picking a filter goes on with it.
  fileprivate func selectLocal(_ result: QuickSearchLocalItem) -> Bool {
    guard renderSnapshot.query == activeSearchQuery,
          renderSnapshot.localResults.contains(where: { $0.id == result.id }) ||
          renderSnapshot.messageResults.contains(where: { $0.id == result.id })
    else { return false }

    switch result {
      case let .chat(chatResult):
        recordSelection(peer: chatResult.peer)
        Task { @MainActor in
          if let nav2 = dependencies.nav2 {
            await nav2.openChat(
              peer: chatResult.peer,
              space: chatResult.snapshot.item.space
            )
          } else {
            dependencies.requestOpenChat(peer: chatResult.peer)
          }
        }
      case let .knownUser(user):
        openKnownUser(user)
      case let .remoteUser(user):
        openRemoteUser(user)
      case let .space(space):
        if let nav2 = dependencies.nav2 {
          nav2.openSpace(space)
        } else {
          nav3?.selectSpace(space.id)
        }
      case let .command(command):
        runCommand(command)
      case let .registeredCommand(item):
        commandRegistry?.perform(item.id)
      case let .createThread(title, spaceId, _):
        NewThreadAction.start(dependencies: dependencies, spaceId: spaceId, title: title)
      case let .message(result):
        recordSelection(peer: result.peer)
        openMessageResult(result)
      case let .filter(filter, _):
        addFilter(filter)
        return false
    }
    return true
  }

  private func openRemoteUser(_ user: ApiUser) {
    recordSelection(peer: .user(id: user.id))
    Task { @MainActor in
      if let nav2 = dependencies.nav2 {
        await nav2.openChat(peer: .user(id: user.id))
      } else {
        dependencies.requestOpenChat(peer: .user(id: user.id))
      }
    }
  }

  private func openKnownUser(_ user: User) {
    recordSelection(peer: .user(id: user.id))
    Task { @MainActor in
      if let nav2 = dependencies.nav2 {
        await nav2.openChat(peer: .user(id: user.id))
      } else {
        dependencies.requestOpenChat(peer: .user(id: user.id))
      }
    }
  }

  private func prewarmCatalog() {
    catalogPrewarmTask?.cancel()
    catalogPrewarmTask = Task { [weak self, catalogService] in
      let revision = await catalogService.start()
      guard Task.isCancelled == false, let self else { return }
      appliedCatalogRevision = revision
      runLocalProjection()
    }
  }

  private func observeCatalogInvalidations() {
    catalogInvalidationTask?.cancel()
    catalogInvalidationTask = Task { [weak self, catalogService] in
      let invalidations = await catalogService.invalidations()
      var isInitialRevision = true
      for await _ in invalidations {
        guard Task.isCancelled == false, let self, isPresented else { return }
        scheduleCatalogRefresh(
          debounce: isInitialRevision == false,
          alwaysProject: isInitialRevision
        )
        isInitialRevision = false
      }
    }
  }

  private func scheduleCatalogRefresh(debounce: Bool, alwaysProject: Bool) {
    catalogRefreshTask?.cancel()
    catalogRefreshTask = Task { [weak self, catalogService] in
      if debounce {
        do {
          try await Task.sleep(nanoseconds: 80_000_000)
        } catch {
          return
        }
      }

      let revision = await catalogService.start()
      guard Task.isCancelled == false, let self, isPresented else { return }
      let revisionChanged = appliedCatalogRevision != revision
      appliedCatalogRevision = revision
      if revisionChanged || alwaysProject {
        runLocalProjection()
      }
    }
  }

  private func bindCommandRegistry() {
    withObservationTracking { [weak self] in
      _ = self?.commandRegistry?.items
    } onChange: { [weak self] in
      Task { @MainActor [weak self] in
        self?.rebuildLocalResults()
        self?.bindCommandRegistry()
      }
    }
  }

  private var commandResults: [QuickSearchCommand] {
    guard let preparedQuery = InlineSearchMatcher.prepare(activeSearchQuery) else {
      return QuickSearchCommand.allCases.filter { $0.isAvailable(in: commandContext) }
    }
    let context = commandContext
    return QuickSearchCommand.allCases
      .filter { $0.isAvailable(in: context) }
      .compactMap { command -> RankedCommand? in
        guard command.isLikelyIntent(for: activeSearchQuery) else { return nil }
        guard let match = InlineSearchMatcher.match(
          query: preparedQuery,
          fields: commandSearchFields(for: command)
        ) else { return nil }
        return RankedCommand(command: command, match: match)
      }
      .sorted { lhs, rhs in
        if lhs.match != rhs.match {
          return InlineSearchMatch.isBetter(lhs.match, than: rhs.match)
        }
        let titleComparison = lhs.command.title.localizedCaseInsensitiveCompare(rhs.command.title)
        if titleComparison != .orderedSame {
          return titleComparison == .orderedAscending
        }
        return lhs.command.rawValue < rhs.command.rawValue
      }
      .map(\.command)
  }

  private var registeredCommandResults: [CommandBarItem] {
    guard let preparedQuery = InlineSearchMatcher.prepare(activeSearchQuery) else {
      return registeredCommandItems.sorted(by: registeredCommandPrecedes)
    }
    return registeredCommandItems
      .compactMap { item -> RankedRegisteredCommand? in
        guard let match = InlineSearchMatcher.match(
          query: preparedQuery,
          fields: commandSearchFields(for: item)
        ) else { return nil }
        return RankedRegisteredCommand(item: item, match: match)
      }
      .sorted { lhs, rhs in
        if lhs.match != rhs.match {
          return InlineSearchMatch.isBetter(lhs.match, than: rhs.match)
        }
        return registeredCommandPrecedes(lhs.item, rhs.item)
      }
      .map(\.item)
  }

  private var registeredCommandItems: [CommandBarItem] {
    commandRegistry?.items.filter(\.isEnabled) ?? []
  }

  private var createThreadResult: QuickSearchLocalItem? {
    let trimmedQuery = activeSearchQuery.trimmingCharacters(in: .whitespacesAndNewlines)
    guard trimmedQuery.isEmpty == false else { return nil }
    guard let spaceContext = activeSpaceContext else { return nil }
    guard isSearchComplete else { return nil }
    guard hasAnySearchResults == false else { return nil }
    return .createThread(title: trimmedQuery, spaceId: spaceContext.id, spaceName: spaceContext.name)
  }

  private var hasAnySearchResults: Bool {
    if catalogProjection.chats.isEmpty == false { return true }
    if catalogProjection.knownUsers.isEmpty == false { return true }
    if promotedGlobalUsers.isEmpty == false { return true }
    if messageResults.isEmpty == false { return true }
    if spaceResults.isEmpty == false { return true }
    if otherUserResults.isEmpty == false { return true }
    if commandResults.isEmpty == false { return true }
    if registeredCommandResults.isEmpty == false { return true }
    return false
  }

  private var isSearchComplete: Bool {
    isLocalSearchPending == false &&
      isMessageSearching == false &&
      isCloudMessageSearching == false &&
      isGlobalSearching == false &&
      error == nil
  }

  private var activeSpaceContext: (id: Int64, name: String?)? {
    guard let spaceId = commandContext.selectedSpaceId else { return nil }
    return (id: spaceId, name: nil)
  }

  /// The open space, unless a chat was picked: it can be anywhere.
  private var messageSearchSpaceId: Int64? {
    filters.contains { $0.key == .chat } ? nil : commandContext.selectedSpaceId
  }

  private var cloudMessageScope: CloudMessageSearchScope {
    CloudMessageSearchScope(
      spaceId: messageSearchSpaceId, includeArchived: true, filters: MessageSearchFilters(filters)
    )
  }

  private var messageSearchOptions: LocalMessageSearchOptions {
    LocalMessageSearchOptions(
      spaceId: messageSearchSpaceId,
      limit: 20,
      includeArchived: true,
      sort: .newest,
      filters: MessageSearchFilters(filters)
    )
  }

  private func openMessageResult(_ result: InlineSearchMessageResult) {
    let peer = result.peer
    let messageId = result.messageId

    // A hit in a chat this Mac never stored, such as a thread never opened:
    // the chat-ID path fetches the chat before opening it at the message.
    guard result.isChatStored else {
      Task { @MainActor in
        await dependencies.requestOpenChat(chatId: result.chatId, targetMessageId: messageId)
      }
      return
    }

    Task { @MainActor in
      if let nav2 = dependencies.nav2 {
        if nav2.currentRoute.selectedPeer == peer {
          ChatsManager
            .get(for: peer, chatId: result.chatId)
            .scrollTo(msgId: messageId, reason: .search)
        } else {
          nav2.requestOpenChat(
            peer: peer,
            targetMessageId: messageId,
            database: dependencies.database
          )
        }
      } else if nav3?.currentRoute.selectedPeer == peer {
        ChatsManager
          .get(for: peer, chatId: result.chatId)
          .scrollTo(msgId: messageId, reason: .search)
      } else {
        dependencies.requestOpenChat(peer: peer, targetMessageId: messageId)
      }
    }
  }

  private func searchMessages(query: String, generation: UInt64) {
    guard LocalMessageSearch.isSearchable(query) else { return }
    isMessageSearching = true
    let options = messageSearchOptions
    messageSearchTask = Task { [weak self, database = dependencies.database] in
      try? await Task.sleep(for: .milliseconds(120))
      guard Task.isCancelled == false else { return }
      do {
        let results = try await LocalMessageSearch.search(db: database, query: query, options: options)
        guard Task.isCancelled == false, let self, self.searchGeneration == generation else { return }
        self.localMessages = results
        self.isMessageSearching = false
        self.publishMessageResults()
      } catch {
        Log.shared.error("Failed local command-bar message search", error: error)
        guard Task.isCancelled == false, let self, self.searchGeneration == generation else { return }
        self.searchError = error
        self.isMessageSearching = false
        self.rebuildLocalResults()
      }
    }
  }

  /// Account-wide whole-word hits, newest first, ahead of this Mac's own hits.
  /// Offline or on failure, the section keeps the local hits.
  private func searchCloudMessages(query: String, generation: UInt64) {
    guard LocalMessageSearch.isSearchable(query) else { return }
    isCloudMessageSearching = true
    let scope = cloudMessageScope
    cloudMessageSearchTask = Task { [weak self, database = dependencies.database] in
      try? await Task.sleep(for: .milliseconds(250))
      guard Task.isCancelled == false else { return }
      let page: CloudMessageSearchPage?
      do {
        page = try await Self.messagePage(query: query, scope: scope, cursor: nil, database: database)
      } catch {
        Log.shared.error("Account-wide command-bar message search failed", error: error)
        page = nil
      }
      guard Task.isCancelled == false, let self, self.searchGeneration == generation else { return }
      self.cloudMessagePage = page
      self.isCloudMessageSearching = false
      self.publishMessageResults()
    }
  }

  /// The end of the list shows: the next page of older hits.
  func loadOlderMessages() {
    guard olderMessagesTask == nil, let cursor = cloudMessagePage?.nextCursor else { return }
    let generation = searchGeneration
    let query = activeSearchQuery
    let scope = cloudMessageScope
    olderMessagesTask = Task { [weak self, database = dependencies.database] in
      let older: CloudMessageSearchPage?
      do {
        older = try await Self.messagePage(query: query, scope: scope, cursor: cursor, database: database)
      } catch {
        // The hits shown stay; scrolling to the end again asks again.
        Log.shared.error("Older command-bar message hits failed", error: error)
        older = nil
      }
      guard Task.isCancelled == false, let self, self.searchGeneration == generation else { return }
      olderMessagesTask = nil
      if let older, let page = cloudMessagePage {
        cloudMessagePageCount += 1
        cloudMessagePage = CloudMessageSearchPage(
          results: page.results + older.results,
          nextCursor: older.nextCursor,
          indexIncomplete: page.indexIncomplete || older.indexIncomplete
        )
      } else if messageResults.isEmpty {
        // Nothing is listed to scroll through, so nothing would ask again.
        cloudMessagePage = nil
      }
      publishMessageResults()
    }
    rebuildLocalResults()
  }

  /// A page with hits in it: the server can answer an empty page with more behind it.
  private static func messagePage(
    query: String, scope: CloudMessageSearchScope, cursor: String?, database: AppDatabase
  ) async throws -> CloudMessageSearchPage {
    var page = try await CloudMessageSearch.search(query: query, scope: scope, cursor: cursor, db: database)
    for _ in 0 ..< 4 {
      guard page.results.isEmpty, let next = page.nextCursor else { break }
      page = try await CloudMessageSearch.search(query: query, scope: scope, cursor: next, db: database)
    }
    return page
  }

  private func publishMessageResults() {
    messageResults = InlineSearchMessageResult
      .merge(
        cloud: cloudMessagePage?.results,
        local: localMessages,
        cloudHasMore: cloudMessagePage?.nextCursor != nil,
        indexIncomplete: cloudMessagePage?.indexIncomplete ?? false
      )
      .map { .message($0) }
    rebuildLocalResults()
  }

  private func searchGlobalUsers(query: String, generation: UInt64) {
    guard let preparedQuery = InlineSearchMatcher.prepare(query), preparedQuery.compact.count >= 2 else { return }
    isGlobalSearching = true
    globalSearchTask = Task { [weak self] in
      try? await Task.sleep(for: .milliseconds(250))
      guard Task.isCancelled == false else { return }
      do {
        let users = try await InlineRPCClient.shared.searchContacts(query: query).users
        let rankedUsers = await Task.detached(priority: .userInitiated) {
          Self.rankGlobalUsers(users, query: preparedQuery)
        }.value
        guard Task.isCancelled == false, let self, self.searchGeneration == generation else { return }
        self.rawGlobalResults = rankedUsers
        self.isGlobalSearching = false
        self.rebuildLocalResults()
      } catch {
        guard Task.isCancelled == false, let self, self.searchGeneration == generation else { return }
        self.searchError = error
        self.isGlobalSearching = false
        self.rebuildLocalResults()
      }
    }
  }

  private func cancelEnrichmentTasks() {
    localProjectionTask?.cancel()
    messageSearchTask?.cancel()
    cloudMessageSearchTask?.cancel()
    olderMessagesTask?.cancel()
    olderMessagesTask = nil
    globalSearchTask?.cancel()
    endLocalProjectionSignpost(reason: "cancelled")
    localProjectionToken &+= 1
    isLocalSearchPending = false
    isMessageSearching = false
    isCloudMessageSearching = false
    isGlobalSearching = false
  }

  private func runLocalProjection() {
    let filterInput = filterInput
    let query = filterInput?.value ?? activeSearchQuery
    localProjectionTask?.cancel()
    endLocalProjectionSignpost(reason: "superseded")
    localProjectionToken &+= 1
    let token = localProjectionToken
    isLocalSearchPending = true
    beginLocalProjectionSignpost(query: query)

    localProjectionTask = Task { [weak self, catalogService, usageStore] in
      let usage = await usageStore.rankingSignals(for: query)
      guard Task.isCancelled == false, let self else { return }
      let projection = await catalogService.project(CommandBarCatalogService.ProjectionRequest(
        query: query,
        usage: usage,
        contextSpaceId: commandContext.selectedSpaceId,
        scope: InlineSearchScope(includeArchived: true),
        suggestionLimit: filterInput == nil ? 5 : 20,
        chatLimit: filterInput == nil && InlineSearchMatcher.prepare(query) == nil ? 5 : 20,
        includeSpaces: supportsSpaceSelection
      ))
      guard Task.isCancelled == false, localProjectionToken == token else { return }
      catalogProjection = projection.chats
      spaceResults = projection.spaces
      isLocalSearchPending = false
      endLocalProjectionSignpost(reason: "published")
      if filterInput != nil, filterSuggestions.isEmpty {
        // Nothing the filter could be, such as a colon in ordinary text: search for the words as typed.
        search(suggestsFilters: false)
        return
      }
      rebuildLocalResults()
    }
  }

  private func beginLocalProjectionSignpost(query: String) {
    let signpostID = OSSignpostID(log: performanceLog)
    activeLocalProjectionSignpost = signpostID
    os_signpost(
      .begin,
      log: performanceLog,
      name: "CommandBarLocalProjection",
      signpostID: signpostID,
      "query_length=%{public}ld",
      query.utf8.count
    )
  }

  private func endLocalProjectionSignpost(reason: String) {
    guard let signpostID = activeLocalProjectionSignpost else { return }
    os_signpost(
      .end,
      log: performanceLog,
      name: "CommandBarLocalProjection",
      signpostID: signpostID,
      "%{public}s",
      reason
    )
    activeLocalProjectionSignpost = nil
  }

  /// What the filter being typed can be.
  private var filterSuggestions: [QuickSearchLocalItem] {
    guard let filterInput else { return [] }
    let value = filterInput.value
    let chats = catalogProjection.suggestions + catalogProjection.chats
    switch filterInput.key {
      case .from:
        var people: [QuickSearchLocalItem] = []
        let you = String(localized: "You")
        if let userId = dependencies.auth.currentUserId,
           value.isEmpty || you.range(of: value, options: [.caseInsensitive, .anchored]) != nil
           || "me".hasPrefix(value.lowercased())
        {
          people.append(.filter(.from(userId: userId, name: you), avatar: nil))
        }
        for chat in chats {
          guard case let .user(id) = chat.peer, id != dependencies.auth.currentUserId else { continue }
          people.append(.filter(.from(userId: id, name: chat.title), avatar: .chat(chat)))
        }
        for user in catalogProjection.knownUsers.map(\.user) where user.id != dependencies.auth.currentUserId {
          people.append(.filter(.from(userId: user.id, name: user.displayName), avatar: .user(user)))
        }
        return people
      case .chat:
        return chats.map { .filter(.chat($0.peer, title: $0.title), avatar: .chat($0)) }
      case .kind:
        return MessageSearchFilters.Kind.allCases
          .filter { value.isEmpty || $0.rawValue.hasPrefix(value.lowercased()) }
          .map { .filter(.kind($0), avatar: nil) }
      case .since, .before:
        guard let day = MessageSearchFilterInput.day(value) else {
          return value.isEmpty && filterInput.key == .since
            ? QuickSearchDatePreset.allCases.map { .filter(.since($0.start()), avatar: nil) }
            : []
        }
        return [.filter(filterInput.key == .since ? .since(day) : .before(day), avatar: nil)]
    }
  }

  private func rebuildLocalResults() {
    guard filterInput == nil, filters.isEmpty else {
      let suggestions = filterSuggestions
      localSections = suggestions.isEmpty ? [] : [QuickSearchLocalSection(kind: .filters, items: suggestions)]
      localResults = suggestions
      guard isLocalSearchPending == false else { return }
      publishRenderSnapshot()
      return
    }
    var sections: [QuickSearchLocalSection] = []
    let suggestions = catalogProjection.suggestions.map(QuickSearchLocalItem.chat)
    var rankedChats: [RankedPrimaryItem] = []
    rankedChats.reserveCapacity(
      catalogProjection.chats.count + catalogProjection.knownUsers.count + promotedGlobalUsers.count
    )
    for result in catalogProjection.chats {
      rankedChats.append(RankedPrimaryItem(item: .chat(result), score: result.score, order: rankedChats.count))
    }
    for result in catalogProjection.knownUsers {
      rankedChats.append(RankedPrimaryItem(item: .knownUser(result.user), score: result.score, order: rankedChats.count))
    }
    for result in promotedGlobalUsers {
      rankedChats.append(RankedPrimaryItem(item: .remoteUser(result.user), score: result.score, order: rankedChats.count))
    }
    let chats = rankedChats
      .sorted { lhs, rhs in
        lhs.score == rhs.score ? lhs.order < rhs.order : lhs.score > rhs.score
      }
      .prefix(20)
      .map(\.item)
    if suggestions.isEmpty == false {
      sections.append(QuickSearchLocalSection(kind: .suggestions, items: suggestions))
    }
    if chats.isEmpty == false {
      sections.append(QuickSearchLocalSection(kind: .chats, items: chats))
    }
    // A few more people from the server, right under chats and above spaces,
    // commands and messages, so they are never buried.
    let otherUsers = otherUserResults
    if otherUsers.isEmpty == false {
      sections.append(QuickSearchLocalSection(kind: .otherUsers, items: otherUsers))
    }

    if InlineSearchMatcher.prepare(activeSearchQuery) != nil,
       supportsSpaceSelection,
       spaceResults.isEmpty == false {
      sections.append(QuickSearchLocalSection(kind: .spaces, items: spaceResults.map(QuickSearchLocalItem.space)))
    }

    var commands = commandResults.map(QuickSearchLocalItem.command)
    commands.append(contentsOf: registeredCommandResults.map(QuickSearchLocalItem.registeredCommand))
    if let createThreadResult {
      commands.append(createThreadResult)
    }
    if commands.isEmpty == false {
      sections.append(QuickSearchLocalSection(kind: .commands, items: commands))
    }

    localSections = sections
    localResults = sections.flatMap(\.items)
    guard isLocalSearchPending == false else { return }
    publishRenderSnapshot()
  }

  private func publishRenderSnapshot() {
    let shouldResetSelection = renderSnapshot.query != activeSearchQuery
    let selectionWasAtFirstResult = selectedResultID == renderSnapshot.resultIDs.first
    renderSnapshot = QuickSearchRenderSnapshot(
      query: activeSearchQuery,
      localSections: localSections,
      localResults: localResults,
      messageResults: messageResults,
      isLoading: isLoading,
      olderMessagesPage: cloudMessagePage?.nextCursor == nil ? nil : cloudMessagePageCount,
      isLoadingOlderMessages: olderMessagesTask != nil,
      needsWords: filters.isEmpty == false && filterInput == nil
        && LocalMessageSearch.isSearchable(activeSearchQuery) == false,
      errorDescription: searchError?.localizedDescription
    )
    if shouldResetSelection || selectionWasAtFirstResult {
      selectedResultID = renderSnapshot.resultIDs.first
    } else {
      clampSelection()
    }
  }

  /// Server hits that rank with your chats: exact matches, and bots. The
  /// server only returns bots you can reach, such as your own, so a bot this
  /// Mac hasn't stored yet still sits with your chats, not with strangers.
  private var promotedGlobalUsers: [RankedGlobalUser] {
    let represented = representedLocalUserIDs
    return rawGlobalResults.filter {
      Self.ranksWithChats($0) && represented.contains($0.user.id) == false
    }
  }

  /// Everyone else the server found, in its own short section.
  private var otherUserResults: [QuickSearchLocalItem] {
    let represented = representedLocalUserIDs
    return rawGlobalResults
      .filter { Self.ranksWithChats($0) == false && represented.contains($0.user.id) == false }
      .prefix(Self.otherUsersLimit)
      .map { .remoteUser($0.user) }
  }

  private static let otherUsersLimit = 5

  private static func ranksWithChats(_ result: RankedGlobalUser) -> Bool {
    result.match.tier == .exact || result.user.bot == true
  }

  private var representedLocalUserIDs: Set<Int64> {
    let chatUserIDs = Set(
      (catalogProjection.suggestions + catalogProjection.chats).compactMap { result -> Int64? in
        guard case let .user(id) = result.peer else { return nil }
        return id
      }
    )
    return chatUserIDs.union(catalogProjection.knownUsers.map(\.id))
  }

  private func recordSelection(peer: Peer) {
    let selectionQuery = activeSearchQuery
    guard InlineSearchMatcher.prepare(selectionQuery) != nil else { return }
    Task { [usageStore] in
      await usageStore.recordSelection(of: peer, query: selectionQuery)
    }
  }

  private func registeredCommandPrecedes(_ lhs: CommandBarItem, _ rhs: CommandBarItem) -> Bool {
    if lhs.priority != rhs.priority {
      return lhs.priority > rhs.priority
    }
    let titleComparison = lhs.title.localizedCaseInsensitiveCompare(rhs.title)
    if titleComparison != .orderedSame {
      return titleComparison == .orderedAscending
    }
    return lhs.id < rhs.id
  }

  private nonisolated static func rankGlobalUsers(
    _ users: [ApiUser],
    query: InlineSearchPreparedQuery
  ) -> [RankedGlobalUser] {
    users
      .compactMap { user -> RankedGlobalUser? in
        let fullName = quickSearchUserTitle(user)
        guard let match = InlineSearchMatcher.match(
          query: query,
          fields: [
            InlineSearchField(user.anyName, priority: 500),
            InlineSearchField(fullName, priority: 450),
            InlineSearchField(user.username.map { "@\($0)" }, priority: 600),
            InlineSearchField(user.username, priority: 550),
            InlineSearchField(user.email, priority: 300),
          ]
        ) else { return nil }
        return RankedGlobalUser(user: user, match: match)
      }
      .sorted { lhs, rhs in
        if lhs.match != rhs.match {
          return InlineSearchMatch.isBetter(lhs.match, than: rhs.match)
        }
        let order = lhs.user.anyName.localizedCaseInsensitiveCompare(rhs.user.anyName)
        if order != .orderedSame {
          return order == .orderedAscending
        }
        return lhs.user.id < rhs.user.id
      }
      .prefix(20)
      .map { $0 }
  }

  private func runCommand(_ command: QuickSearchCommand) {
    switch command {
      case .settings:
        if let openSettings {
          openSettings()
        } else {
          dependencies.appBridge.openSettings(dependencies: dependencies)
        }
#if SPARKLE
      case .checkForUpdates:
        dependencies.updates.performPrimaryAction()
#endif
      case .backHome:
        if let nav2 = dependencies.nav2,
           let homeIndex = nav2.tabs.firstIndex(of: .home) {
          nav2.setActiveTab(index: homeIndex)
        } else {
          nav3?.selectHome()
        }
      case .newThread:
        if let nav2 = dependencies.nav2 {
          NewThreadAction.start(dependencies: dependencies, spaceId: nav2.activeSpaceId)
        } else {
          nav3?.open(.newChat(spaceId: commandContext.selectedSpaceId))
        }
      case .inviteToSpace:
        guard let spaceId = commandContext.selectedSpaceId else { return }
        if let nav2 = dependencies.nav2 {
          nav2.navigate(to: .inviteToSpace)
        } else {
          nav3?.beginInvite(spaceId: spaceId)
        }
      case .newSpace:
        if let nav2 = dependencies.nav2 {
          nav2.navigate(to: .createSpace)
        } else {
          nav3?.open(.createSpace)
        }
    }
  }

  private func bindCommandContext() {
    withObservationTracking { [weak self] in
      guard let self else { return }
      let context: QuickSearchCommandContext
      if let nav2 = dependencies.nav2 {
        let activePeer: Peer?
        switch nav2.currentRoute {
        case let .chat(peer), let .chatInfo(peer):
          activePeer = peer
        default:
          activePeer = nil
        }

        context = QuickSearchCommandContext(
          activePeer: activePeer,
          selectedSpaceId: nav2.activeSpaceId,
          hasSelectedMessage: false
        )
      } else {
        context = QuickSearchCommandContext(
          activePeer: nav3?.currentReplyThreadPeer ?? nav3?.currentRoute.selectedPeer,
          selectedSpaceId: nav3?.selectedSpaceId,
          hasSelectedMessage: false
        )
      }
      if commandContext != context {
        commandContext = context
        runLocalProjection()
        rebuildLocalResults()
      }
    } onChange: { [weak self] in
      Task { @MainActor [weak self] in
        self?.bindCommandContext()
      }
    }
  }

  private var trimmedQuery: String {
    query.trimmingCharacters(in: .whitespacesAndNewlines)
  }

  private nonisolated static func singleLineQuery(_ value: String) -> String {
    value.components(separatedBy: .newlines).joined(separator: " ")
  }

  private var supportsSpaceSelection: Bool {
    dependencies.nav2 != nil || nav3 != nil
  }

  private func commandSearchFields(for command: QuickSearchCommand) -> [InlineSearchField] {
    var fields = [InlineSearchField(command.title, priority: 620)]
    fields.append(contentsOf: command.keywords.map { InlineSearchField($0, priority: 420) })
    fields.append(InlineSearchField(([command.title] + command.keywords).joined(separator: " "), priority: 260))
    return fields
  }

  private func commandSearchFields(for item: CommandBarItem) -> [InlineSearchField] {
    var fields = [InlineSearchField(item.title, priority: 640 + item.priority)]
    fields.append(contentsOf: item.keywords.map { InlineSearchField($0, priority: 420) })
    fields.append(InlineSearchField(([item.title] + item.keywords).joined(separator: " "), priority: 260))
    return fields
  }

  private struct RankedCommand {
    let command: QuickSearchCommand
    let match: InlineSearchMatch
  }

  private struct RankedRegisteredCommand {
    let item: CommandBarItem
    let match: InlineSearchMatch
  }

  private struct RankedPrimaryItem {
    let item: QuickSearchLocalItem
    let score: Int
    let order: Int
  }

  private struct RankedGlobalUser: Sendable {
    let user: ApiUser
    let match: InlineSearchMatch

    var score: Int {
      match.tier.rawValue * 100_000 + match.fieldPriority
    }
  }
}

struct QuickSearchOverlayView: View {
  let viewModel: QuickSearchViewModel
  let onDismiss: () -> Void

  @Environment(\.colorScheme) private var colorScheme

  var body: some View {
    let snapshot = viewModel.renderSnapshot
    let shape = RoundedRectangle(cornerRadius: QuickSearchLayout.cornerRadius, style: .continuous)
    let content = VStack(spacing: 0) {
      searchHeader
      if viewModel.query.isEmpty == false || viewModel.filters.isEmpty == false {
        QuickSearchFilterBar(
          filters: viewModel.filters,
          onBegin: viewModel.beginFilter,
          onAdd: viewModel.addFilter,
          onRemove: viewModel.removeFilter
        )
        .padding(.horizontal, QuickSearchLayout.contentHorizontalPadding + QuickSearchLayout.searchBarTextInset)
        .padding(.bottom, QuickSearchLayout.searchHeaderVerticalPadding)
      }
      Divider()
        .frame(height: QuickSearchLayout.separatorHeight)
      QuickSearchResultsView(
        localSections: snapshot.localSections,
        localResults: snapshot.localResults,
        messageResults: snapshot.messageResults,
        selectedIndex: viewModel.selectedIndex,
        isLoading: snapshot.isLoading,
        olderMessagesPage: snapshot.olderMessagesPage,
        isLoadingOlderMessages: snapshot.isLoadingOlderMessages,
        needsWords: snapshot.needsWords,
        errorDescription: snapshot.errorDescription,
        query: snapshot.query,
        scrollQuery: viewModel.query,
        rowHeight: QuickSearchLayout.rowHeight,
        rowSpacing: QuickSearchLayout.rowSpacing,
        rowInnerPadding: QuickSearchLayout.rowInnerPadding,
        sectionHeaderHeight: QuickSearchLayout.sectionHeaderHeight,
        sectionSpacing: QuickSearchLayout.sectionSpacing,
        onSelectLocal: { result in
          if viewModel.selectLocal(result) {
            onDismiss()
          }
        },
        onReachEnd: viewModel.loadOlderMessages
      )
      .frame(maxHeight: .infinity)
    }
    .frame(maxWidth: .infinity, maxHeight: .infinity)

    Group {
      if #available(macOS 26.0, *) {
        content
          .background(shape.fill(tint))
          .glassEffect(.regular, in: shape)
      } else {
        content
          .background(VisualEffectView(material: .popover, blendingMode: .withinWindow))
          .background(shape.fill(tint))
          .compositingGroup()
          .clipShape(shape)
      }
    }
  }

  private var searchHeader: some View {
    QuickSearchSingleLineField(
      text: Binding(
        get: { viewModel.query },
        set: { viewModel.updateQuery($0) }
      ),
      placeholder: String(localized: "Search chats, members, and messages"),
      focusToken: viewModel.focusToken,
      onSubmit: {
        if viewModel.activateSelection() {
          onDismiss()
        }
      },
      onDeleteAtStart: viewModel.removeLastFilter
    )
    .frame(maxWidth: .infinity, minHeight: QuickSearchLayout.searchBarHeight, alignment: .leading)
    .padding(.horizontal, QuickSearchLayout.searchBarTextInset)
    .padding(.horizontal, QuickSearchLayout.contentHorizontalPadding)
    .padding(.vertical, QuickSearchLayout.searchHeaderVerticalPadding)
    .frame(height: QuickSearchLayout.searchHeaderHeight)
  }

  private var tint: Color {
    let opacity = colorScheme == .dark ? 0.14 : 0.16
    return colorScheme == .dark ? Color.black.opacity(opacity) : Color.white.opacity(opacity)
  }
}

private struct QuickSearchSingleLineField: NSViewRepresentable {
  @Binding var text: String

  let placeholder: String
  let focusToken: UUID
  let onSubmit: () -> Void
  /// Backspace with nothing before the caret; true when it did something.
  let onDeleteAtStart: () -> Bool

  func makeCoordinator() -> Coordinator {
    Coordinator(text: $text, onSubmit: onSubmit, onDeleteAtStart: onDeleteAtStart)
  }

  func makeNSView(context: Context) -> NSTextField {
    let field = NSTextField()
    field.delegate = context.coordinator
    field.isBordered = false
    field.drawsBackground = false
    field.focusRingType = .none
    field.font = .systemFont(ofSize: 15, weight: .medium)
    field.textColor = .labelColor
    field.placeholderAttributedString = NSAttributedString(
      string: placeholder,
      attributes: [
        .font: NSFont.systemFont(ofSize: 15, weight: .medium),
        .foregroundColor: NSColor.secondaryLabelColor,
      ]
    )
    field.usesSingleLineMode = true
    field.maximumNumberOfLines = 1
    field.lineBreakMode = .byTruncatingTail
    field.cell?.wraps = false
    field.cell?.isScrollable = true
    return field
  }

  func updateNSView(_ field: NSTextField, context: Context) {
    context.coordinator.text = $text
    context.coordinator.onSubmit = onSubmit
    context.coordinator.onDeleteAtStart = onDeleteAtStart

    if field.stringValue != text {
      field.stringValue = text
    }

    guard context.coordinator.focusToken != focusToken else { return }
    context.coordinator.focusToken = focusToken
    DispatchQueue.main.async { [weak field] in
      guard let field, let window = field.window else { return }
      window.makeFirstResponder(field)
      field.currentEditor()?.selectedRange = NSRange(location: field.stringValue.utf16.count, length: 0)
    }
  }

  final class Coordinator: NSObject, NSTextFieldDelegate {
    var text: Binding<String>
    var onSubmit: () -> Void
    var onDeleteAtStart: () -> Bool
    var focusToken: UUID?

    init(text: Binding<String>, onSubmit: @escaping () -> Void, onDeleteAtStart: @escaping () -> Bool) {
      self.text = text
      self.onSubmit = onSubmit
      self.onDeleteAtStart = onDeleteAtStart
    }

    func controlTextDidChange(_ notification: Notification) {
      guard let field = notification.object as? NSTextField else { return }
      let singleLineValue = field.stringValue.components(separatedBy: .newlines).joined(separator: " ")
      if field.stringValue != singleLineValue {
        field.stringValue = singleLineValue
        field.currentEditor()?.string = singleLineValue
        field.currentEditor()?.selectedRange = NSRange(location: singleLineValue.utf16.count, length: 0)
      }
      if text.wrappedValue != singleLineValue {
        text.wrappedValue = singleLineValue
      }
    }

    func control(
      _ control: NSControl,
      textView: NSTextView,
      doCommandBy commandSelector: Selector
    ) -> Bool {
      switch commandSelector {
        case #selector(NSResponder.insertNewline(_:)),
             #selector(NSResponder.insertNewlineIgnoringFieldEditor(_:)):
          onSubmit()
          return true
        case #selector(NSResponder.deleteBackward(_:)):
          return textView.selectedRange() == NSRange(location: 0, length: 0) && onDeleteAtStart()
        default:
          return false
      }
    }
  }
}

private struct QuickSearchResultsView: View {
  private static let topAnchorID = "quick-search-scroll-top"

  let localSections: [QuickSearchLocalSection]
  let localResults: [QuickSearchLocalItem]
  let messageResults: [QuickSearchLocalItem]
  let selectedIndex: Int
  let isLoading: Bool
  let olderMessagesPage: Int?
  let isLoadingOlderMessages: Bool
  let needsWords: Bool
  let errorDescription: String?
  let query: String
  let scrollQuery: String
  let rowHeight: CGFloat
  let rowSpacing: CGFloat
  let rowInnerPadding: CGFloat
  let sectionHeaderHeight: CGFloat
  let sectionSpacing: CGFloat
  let onSelectLocal: (QuickSearchLocalItem) -> Void
  /// The end of the list came on screen, with older message hits to ask for.
  let onReachEnd: () -> Void

  @State private var fullyVisibleRowIDs: Set<String> = []

  private var trimmedQuery: String {
    query.trimmingCharacters(in: .whitespacesAndNewlines)
  }

  var body: some View {
    let hasAnyResults = !localResults.isEmpty || !messageResults.isEmpty
    let rows = visibleRows(
      localSections: localSections,
      messageResults: messageResults
    )
    let scrollState = QuickSearchScrollState(
      query: scrollQuery,
      selectedIndex: selectedIndex,
      selectedRowID: rows.first(where: { $0.resultIndex == selectedIndex })?.id
    )

    ScrollViewReader { proxy in
      ScrollView(.vertical) {
        LazyVStack(alignment: .leading, spacing: rowSpacing) {
          // Pages without a hit keep loading until one has some or the search ends.
          if hasAnyResults || olderMessagesPage != nil {
            ForEach(rows) { row in
              QuickSearchResultRowView(
                row: row,
                selectedIndex: selectedIndex,
                rowHeight: rowHeight,
                rowInnerPadding: rowInnerPadding,
                sectionHeaderHeight: sectionHeaderHeight,
                onSelectLocal: onSelectLocal
              )
              .onScrollVisibilityChange(threshold: 0.99) { isFullyVisible in
                updateVisibility(of: row.id, isFullyVisible: isFullyVisible)
              }
            }
            if let olderMessagesPage {
              QuickSearchLoadingRow(rowHeight: rowHeight, rowInnerPadding: rowInnerPadding)
                .opacity(isLoadingOlderMessages ? 1 : 0)
                .onScrollVisibilityChange(threshold: 0.1) { isVisible in
                  if isVisible { onReachEnd() }
                }
                .id("quick-search-older-\(olderMessagesPage)")
            }
          } else if needsWords {
            QuickSearchEmptyRow(
              text: String(localized: "Type a word to search for"),
              rowHeight: rowHeight,
              rowInnerPadding: rowInnerPadding
            )
          } else if isLoading {
            QuickSearchLoadingRow(rowHeight: rowHeight, rowInnerPadding: rowInnerPadding)
          } else if let errorDescription {
            QuickSearchEmptyRow(
              text: "Failed to load: \(errorDescription)",
              rowHeight: rowHeight,
              rowInnerPadding: rowInnerPadding
            )
          } else if !trimmedQuery.isEmpty {
            QuickSearchEmptyRow(text: "No results found", rowHeight: rowHeight, rowInnerPadding: rowInnerPadding)
          }
        }
        .id(Self.topAnchorID)
        .frame(maxWidth: .infinity, alignment: .leading)
      }
      .contentMargins(
        .horizontal,
        QuickSearchLayout.listContentHorizontalInset,
        for: .scrollContent
      )
      .contentMargins(
        .top,
        QuickSearchLayout.listContentTopInset,
        for: .scrollContent
      )
      .contentMargins(
        .bottom,
        QuickSearchLayout.listContentBottomInset,
        for: .scrollContent
      )
      .scrollIndicators(.hidden, axes: .horizontal)
      .scrollBounceBehavior(.basedOnSize, axes: .horizontal)
      .scrollBounceBehavior(.basedOnSize, axes: .vertical)
      .frame(maxWidth: .infinity, alignment: .leading)
      .onAppear {
        scrollToTop(proxy: proxy)
      }
      .onChange(of: scrollState) { oldState, newState in
        updateScrollPosition(from: oldState, to: newState, proxy: proxy)
      }
    }
  }

  private func visibleRows(
    localSections: [QuickSearchLocalSection],
    messageResults: [QuickSearchLocalItem]
  ) -> [QuickSearchVisibleRow] {
    var rows: [QuickSearchVisibleRow] = []
    var resultIndex = 0

    for section in localSections {
      rows.append(.header(
        id: section.kind.rawValue,
        title: section.kind.title,
        topPadding: rows.isEmpty ? 0 : sectionSpacing
      ))
      for result in section.items {
        rows.append(.local(index: resultIndex, item: result))
        resultIndex += 1
      }
    }

    if messageResults.isEmpty == false {
      rows.append(.header(
        id: "messages",
        title: String(localized: "Messages"),
        topPadding: rows.isEmpty ? 0 : sectionSpacing
      ))
      for (index, result) in messageResults.enumerated() {
        rows.append(.local(index: resultIndex + index, item: result))
      }
    }

    return rows
  }

  private func updateVisibility(of rowID: String, isFullyVisible: Bool) {
    if isFullyVisible {
      fullyVisibleRowIDs.insert(rowID)
    } else {
      fullyVisibleRowIDs.remove(rowID)
    }
  }

  private func updateScrollPosition(
    from oldState: QuickSearchScrollState,
    to newState: QuickSearchScrollState,
    proxy: ScrollViewProxy
  ) {
    if oldState.query != newState.query {
      fullyVisibleRowIDs.removeAll(keepingCapacity: true)
      scrollToTop(proxy: proxy)
      return
    }

    guard oldState.selectedIndex != newState.selectedIndex,
          let selectedRowID = newState.selectedRowID,
          !fullyVisibleRowIDs.contains(selectedRowID)
    else { return }

    scroll(
      proxy: proxy,
      to: selectedRowID,
      anchor: newState.selectedIndex > oldState.selectedIndex ? .bottom : .top
    )
  }

  private func scrollToTop(proxy: ScrollViewProxy) {
    scroll(proxy: proxy, to: Self.topAnchorID, anchor: .top)
  }

  private func scroll(proxy: ScrollViewProxy, to id: String, anchor: UnitPoint) {
    var transaction = Transaction()
    transaction.disablesAnimations = true
    withTransaction(transaction) {
      proxy.scrollTo(id, anchor: anchor)
    }
  }
}

private struct QuickSearchScrollState: Equatable {
  let query: String
  let selectedIndex: Int
  let selectedRowID: String?
}

private struct QuickSearchVisibleRow: Identifiable {
  enum Content {
    case header(title: String, topPadding: CGFloat)
    case local(QuickSearchLocalItem)
  }

  let id: String
  let resultIndex: Int?
  let content: Content

  static func header(id: String, title: String, topPadding: CGFloat) -> QuickSearchVisibleRow {
    QuickSearchVisibleRow(
      id: "quick-search-header-\(id)",
      resultIndex: nil,
      content: .header(title: title, topPadding: topPadding)
    )
  }

  static func local(index: Int, item: QuickSearchLocalItem) -> QuickSearchVisibleRow {
    QuickSearchVisibleRow(
      id: "quick-search-local-\(item.id)",
      resultIndex: index,
      content: .local(item)
    )
  }
}

private struct QuickSearchResultRowView: View {
  let row: QuickSearchVisibleRow
  let selectedIndex: Int
  let rowHeight: CGFloat
  let rowInnerPadding: CGFloat
  let sectionHeaderHeight: CGFloat
  let onSelectLocal: (QuickSearchLocalItem) -> Void

  var body: some View {
    VStack(spacing: 0) {
      switch row.content {
        case let .header(title, topPadding):
          QuickSearchSectionHeader(
            title: title,
            height: sectionHeaderHeight,
            rowInnerPadding: rowInnerPadding
          )
          .padding(.top, topPadding)
        case let .local(result):
          QuickSearchRow(
            item: result,
            highlighted: row.resultIndex == selectedIndex,
            rowHeight: rowHeight,
            rowInnerPadding: rowInnerPadding,
            action: { onSelectLocal(result) }
          )
      }
    }
  }
}

private struct QuickSearchSectionHeader: View {
  let title: String
  let height: CGFloat
  let rowInnerPadding: CGFloat

  var body: some View {
    Text(title)
      .font(.system(size: 11, weight: .semibold))
      .foregroundStyle(.secondary)
      .frame(maxWidth: .infinity, minHeight: height, alignment: .leading)
      .padding(.horizontal, rowInnerPadding)
  }
}

private struct QuickSearchRow: View {
  @State private var isHovered: Bool = false
#if SPARKLE
  @Environment(UpdateController.self) private var updates
#endif

  let item: QuickSearchLocalItem
  let highlighted: Bool
  let rowHeight: CGFloat
  let rowInnerPadding: CGFloat
  let action: () -> Void

  init(
    item: QuickSearchLocalItem,
    highlighted: Bool,
    rowHeight: CGFloat,
    rowInnerPadding: CGFloat,
    action: @escaping () -> Void
  ) {
    self.item = item
    self.highlighted = highlighted
    self.rowHeight = rowHeight
    self.rowInnerPadding = rowInnerPadding
    self.action = action
  }

  var body: some View {
    Button(action: action) {
      HStack(alignment: .center, spacing: QuickSearchLayout.iconTextSpacing) {
        switch item {
          case let .chat(result):
            chatIcon(for: result)
              .frame(
                width: QuickSearchLayout.iconContainerSize,
                height: QuickSearchLayout.iconContainerSize,
                alignment: .center
              )
            HStack(spacing: QuickSearchLayout.itemTextSpacing) {
              Text(result.title)
                .lineLimit(1)
              if let subtitle = chatSubtitle(for: result), subtitle != result.title {
                Text(subtitle)
                  .foregroundStyle(.secondary)
                  .lineLimit(1)
              }
              Spacer(minLength: 0)
              Text(result.peer.isThread ? "Thread" : "User")
                .foregroundStyle(.secondary)
                .lineLimit(1)
            }

          case let .knownUser(user):
            knownUserContent(user)

          case let .remoteUser(user):
            remoteUserContent(user)

          case let .space(space):
            SpaceAvatar(space: space, size: QuickSearchLayout.iconSize)
              .frame(
                width: QuickSearchLayout.iconContainerSize,
                height: QuickSearchLayout.iconContainerSize,
                alignment: .center
              )
            HStack(spacing: QuickSearchLayout.itemTextSpacing) {
              Text(space.displayName)
                .lineLimit(1)
              Spacer(minLength: 0)
              Text("Space")
                .foregroundStyle(.secondary)
                .lineLimit(1)
            }

          case let .command(command):
            InitialsCircle(name: title(for: command), size: QuickSearchLayout.iconSize, symbol: command.symbol)
              .frame(
                width: QuickSearchLayout.iconContainerSize,
                height: QuickSearchLayout.iconContainerSize,
                alignment: .center
              )
            HStack(spacing: QuickSearchLayout.itemTextSpacing) {
              Text(title(for: command))
                .lineLimit(1)
              Spacer(minLength: 0)
              Text(command.typeLabel)
                .foregroundStyle(.secondary)
                .lineLimit(1)
            }

          case let .registeredCommand(item):
            InitialsCircle(name: item.title, size: QuickSearchLayout.iconSize, symbol: item.systemImage)
              .frame(
                width: QuickSearchLayout.iconContainerSize,
                height: QuickSearchLayout.iconContainerSize,
                alignment: .center
              )
            HStack(spacing: QuickSearchLayout.itemTextSpacing) {
              Text(item.title)
                .lineLimit(1)
              Spacer(minLength: 0)
              Text(item.typeLabel)
                .foregroundStyle(.secondary)
                .lineLimit(1)
            }

          case let .createThread(title, _, spaceName):
            InitialsCircle(name: title, size: QuickSearchLayout.iconSize, symbol: "plus.bubble.fill")
              .frame(
                width: QuickSearchLayout.iconContainerSize,
                height: QuickSearchLayout.iconContainerSize,
                alignment: .center
              )
            HStack(spacing: QuickSearchLayout.itemTextSpacing) {
              Text("Create \"\(title)\"")
                .lineLimit(1)
              if let spaceName {
                Text(spaceName)
                  .foregroundStyle(.secondary)
                  .lineLimit(1)
              }
              Spacer(minLength: 0)
              Text("Command")
                .foregroundStyle(.secondary)
                .lineLimit(1)
            }

          case let .filter(filter, avatar):
            filterIcon(filter, avatar: avatar)
              .frame(
                width: QuickSearchLayout.iconContainerSize,
                height: QuickSearchLayout.iconContainerSize,
                alignment: .center
              )
            Text(filter.valueTitle)
              .lineLimit(1)

          case let .message(result):
            messageIcon(for: result)
              .frame(
                width: QuickSearchLayout.iconContainerSize,
                height: QuickSearchLayout.iconContainerSize,
                alignment: .center
              )
            HStack(spacing: QuickSearchLayout.itemTextSpacing) {
              Text(result.title)
                .lineLimit(1)
              if result.snippet.isEmpty == false {
                Text(result.highlightedSnippet)
                  .foregroundStyle(.secondary)
                  .lineLimit(1)
              }
              Spacer(minLength: 0)
              Text(result.dateLabel())
                .foregroundStyle(.secondary)
                .lineLimit(1)
            }
        }

        Spacer(minLength: 0)
      }
      .frame(maxWidth: .infinity, alignment: .leading)
      .frame(height: rowHeight)
      .padding(.horizontal, rowInnerPadding)
      .background(
        RoundedRectangle(cornerRadius: Theme.sidebarItemRadius)
          .fill(backgroundColor)
      )
      .contentShape(.interaction, .rect(cornerRadius: Theme.sidebarItemRadius))
      .onHover { isHovered = $0 }
    }
    .buttonStyle(.plain)
  }

  private var backgroundColor: Color {
    if highlighted {
      return .primary.opacity(0.1)
    }
    if isHovered {
      return .primary.opacity(0.05)
    }
    return .clear
  }

  private func title(for command: QuickSearchCommand) -> String {
#if SPARKLE
    if command == .checkForUpdates {
      return updates.phase.menuTitle
    }
#endif
    return command.title
  }

  @ViewBuilder
  private func knownUserContent(_ user: User) -> some View {
    UserAvatar(user: user, size: QuickSearchLayout.iconSize)
      .frame(
        width: QuickSearchLayout.iconContainerSize,
        height: QuickSearchLayout.iconContainerSize,
        alignment: .center
      )
    HStack(spacing: QuickSearchLayout.itemTextSpacing) {
      Text(user.displayName)
        .lineLimit(1)
      if let username = user.username {
        Text("@\(username)")
          .foregroundStyle(.secondary)
          .lineLimit(1)
      }
      Spacer(minLength: 0)
      Text(user.bot ? "Bot" : "User")
        .foregroundStyle(.secondary)
        .lineLimit(1)
    }
  }

  @ViewBuilder
  private func remoteUserContent(_ user: ApiUser) -> some View {
    UserAvatar(apiUser: user, size: QuickSearchLayout.iconSize)
      .frame(
        width: QuickSearchLayout.iconContainerSize,
        height: QuickSearchLayout.iconContainerSize,
        alignment: .center
      )
    HStack(spacing: QuickSearchLayout.itemTextSpacing) {
      Text(quickSearchUserTitle(user))
        .lineLimit(1)
      if let username = user.username {
        Text("@\(username)")
          .foregroundStyle(.secondary)
          .lineLimit(1)
      }
      Spacer(minLength: 0)
      Text(user.bot == true ? "Bot" : "User")
        .foregroundStyle(.secondary)
        .lineLimit(1)
    }
  }

  @ViewBuilder
  private func chatIcon(for result: InlineSearchChatResult) -> some View {
    if let userInfo = result.userInfo {
      SidebarChatIcon(peer: .user(userInfo), size: QuickSearchLayout.iconSize)
    } else if let chat = result.chat {
      SidebarChatIcon(peer: .chat(chat), size: QuickSearchLayout.iconSize)
    } else {
      InitialsCircle(name: result.title, size: QuickSearchLayout.iconSize, symbol: "bubble.fill")
    }
  }

  private func chatSubtitle(for result: InlineSearchChatResult) -> String? {
    guard let referenceLabel = result.chat?.threadReferenceLabel else {
      return result.subtitle
    }
    guard let subtitle = result.subtitle, !subtitle.isEmpty else {
      return referenceLabel
    }
    return "\(subtitle) • \(referenceLabel)"
  }

  @ViewBuilder
  private func filterIcon(_ filter: MessageSearchFilter, avatar: QuickSearchFilterAvatar?) -> some View {
    switch avatar {
      case let .chat(result):
        chatIcon(for: result)
      case let .user(user):
        UserAvatar(user: user, size: QuickSearchLayout.iconSize)
      case nil:
        InitialsCircle(name: filter.valueTitle, size: QuickSearchLayout.iconSize, symbol: filter.symbol)
    }
  }

  @ViewBuilder
  private func messageIcon(for result: InlineSearchMessageResult) -> some View {
    switch result.peer {
      case .thread:
        if let chat = result.chat {
          SidebarChatIcon(peer: .chat(chat), size: QuickSearchLayout.iconSize)
        } else {
          InitialsCircle(name: result.title, size: QuickSearchLayout.iconSize, symbol: "text.bubble.fill")
        }
      case .user:
        if let user = result.peerUser {
          SidebarChatIcon(
            peer: .user(UserInfo(user: user)),
            size: QuickSearchLayout.iconSize
          )
        } else {
          InitialsCircle(name: result.title, size: QuickSearchLayout.iconSize, symbol: "text.bubble.fill")
        }
    }
  }
}

private struct QuickSearchEmptyRow: View {
  let text: String
  let rowHeight: CGFloat
  let rowInnerPadding: CGFloat

  var body: some View {
    HStack(spacing: 0) {
      Text(text)
        .font(.system(size: 13, weight: .medium))
        .foregroundStyle(.secondary)
        .lineLimit(1)
      Spacer(minLength: 0)
    }
    .frame(height: rowHeight)
    .padding(.horizontal, rowInnerPadding)
    .contentShape(.interaction, .rect(cornerRadius: Theme.sidebarItemRadius))
    .opacity(0.7)
    .allowsHitTesting(false)
  }
}

private struct QuickSearchLoadingRow: View {
  let rowHeight: CGFloat
  let rowInnerPadding: CGFloat

  var body: some View {
    HStack(spacing: 8) {
      ProgressView()
        .controlSize(.small)
        .tint(.secondary)
      Text("Searching…")
        .font(.system(size: 13, weight: .medium))
        .foregroundStyle(.secondary)
      Spacer(minLength: 0)
    }
    .frame(height: rowHeight)
    .padding(.horizontal, rowInnerPadding)
    .contentShape(.interaction, .rect(cornerRadius: Theme.sidebarItemRadius))
    .opacity(0.9)
    .allowsHitTesting(false)
  }
}
