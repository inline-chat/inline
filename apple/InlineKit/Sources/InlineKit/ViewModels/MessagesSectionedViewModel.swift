import Combine
import Foundation
import Logger

/// A view model that bridges MessagesProgressiveViewModel and provides day-based sections
/// for use with collection views that need sticky date separators
@MainActor
public class MessagesSectionedViewModel {
  // MARK: - Static Resources (Performance Optimization)

  private static let calendar = Calendar.current
  private static let currentYearFormatter: DateFormatter = {
    let formatter = DateFormatter()
    // formatter.dateFormat = "MMMM d"
    formatter.setLocalizedDateFormatFromTemplate("EMMMMd")

    return formatter
  }()

  private static let otherYearFormatter: DateFormatter = {
    let formatter = DateFormatter()
    // formatter.dateFormat = "MMMM d, yyyy"
    formatter.setLocalizedDateFormatFromTemplate("EMMMMdyyyy")
    return formatter
  }()

  public struct MessageSection {
    public let date: Date
    public let dayString: String
    public var messages: [FullMessage]

    public init(date: Date, dayString: String, messages: [FullMessage]) {
      self.date = date
      self.dayString = dayString
      self.messages = messages
    }
  }

  // MARK: - Public Properties

  public var sections: [MessageSection] = []
  public var messages: [FullMessage] {
    visibleMessages
  }

  public var messagesByID: [Int64: FullMessage] {
    progressiveViewModel.messagesByID
  }

  public var oldestLoadedMessageId: Int64? {
    progressiveViewModel.oldestLoadedMessageId
  }

  public var canLoadOlderFromLocal: Bool {
    progressiveViewModel.canLoadOlderFromLocal
  }

  public var newestLoadedMessageId: Int64? {
    progressiveViewModel.newestLoadedMessageId
  }

  public var canLoadNewerFromLocal: Bool {
    progressiveViewModel.canLoadNewerFromLocal
  }

  public var needsNewerHistoryRepair: Bool {
    progressiveViewModel.needsNewerHistoryRepair
  }

  public var historyCoverage: MessageHistoryCoverageProjection {
    progressiveViewModel.historyCoverage
  }

  public var threadAnchor: FullMessage? {
    progressiveViewModel.threadAnchor
  }

  /// Ordered, revisioned row snapshots (`ChatRowFeed`), alongside the sections.
  public var rowFeed: ChatRowFeed { progressiveViewModel.rowFeed }

  /// Frozen when the opening window was prepared. Reading while this visit is visible
  /// must not move its separator or change the initial landing.
  public let openingUnreadBoundary: Int64?

  public var firstUnreadMessageId: Int64? {
    guard let openingUnreadBoundary else { return nil }
    return ChatUnreadOpening.firstUnreadMessageId(
      in: messages,
      boundary: openingUnreadBoundary,
      of: progressiveViewModel
    )
  }

  public private(set) var collapsedMaxId: Int64?
  public var highestPositiveMessageId: Int64? {
    progressiveViewModel.messages.lazy
      .map(\.message.messageId)
      .filter { $0 > 0 }
      .max()
  }

  // MARK: - Private Properties

  private let progressiveViewModel: MessagesProgressiveViewModel
  private let log = Log.scoped("MessagesSectionedViewModel")
  private var callback: ((_ changeSet: SectionedMessagesChangeSet) -> Void)?

  // MARK: - Init

  public init(
    peer: Peer,
    chatId: Int64? = nil,
    reversed: Bool = false,
    initialState: MessagesProgressiveViewModel.InitialState? = nil,
    collapsedMaxId: Int64? = nil,
    database: AppDatabase = .shared,
    publisher: MessagesPublisher = .shared
  ) {
    self.collapsedMaxId = collapsedMaxId
    openingUnreadBoundary = initialState?.unreadBoundary
    progressiveViewModel = MessagesProgressiveViewModel(
      peer: peer,
      chatId: chatId,
      reversed: reversed,
      initialState: initialState,
      collapsedMaxId: collapsedMaxId,
      database: database,
      publisher: publisher
    )

    // Setup observer for progressive view model changes
    progressiveViewModel.observe { [weak self] update in
      guard let self else { return }
      log.trace("Received progressive update: \(update)")

      let sectionedUpdate = convertToSectionedChangeSet(from: update)
      callback?(sectionedUpdate)
    }

    // Initialize sections from current messages
    rebuildSections()
  }

  // MARK: - Public Methods

  public func observe(_ callback: @escaping (SectionedMessagesChangeSet) -> Void) {
    if self.callback != nil {
      log.warning("Callback already set, re-setting it to a new one will result in undefined behaviour")
    }
    self.callback = callback
  }

  public func loadBatch(at direction: MessagesProgressiveViewModel.MessagesLoadDirection) {
    let previousSectionsSet = Set(sections.map(\.date))
    progressiveViewModel.loadBatch(at: direction)
    // rebuild sections
    rebuildSections()
    publishBatchSectionChange(previousSectionsSet: previousSectionsSet)
  }

  @discardableResult
  public func loadBatchAsync(at direction: MessagesProgressiveViewModel.MessagesLoadDirection) async -> Bool {
    await loadBatchAsync(at: direction, allowUnavailableLocal: false)
  }

  @discardableResult
  public func loadBatchAsync(
    at direction: MessagesProgressiveViewModel.MessagesLoadDirection,
    allowUnavailableLocal: Bool
  ) async -> Bool {
    let previousSectionsSet = Set(sections.map(\.date))
    let didLoad = await progressiveViewModel.loadBatchAsync(
      at: direction,
      allowUnavailableLocal: allowUnavailableLocal
    )
    guard didLoad else { return false }
    guard !Task.isCancelled else { return false }

    rebuildSections()
    publishBatchSectionChange(previousSectionsSet: previousSectionsSet)
    return true
  }

  /// Replaces the current progressive window with the existing local window
  /// centered on a numeric coordinate, then publishes one coherent snapshot
  /// reload. A deleted exact row is accepted only through certified neighbors.
  @discardableResult
  public func loadLocalWindowAroundMessage(messageId: Int64) -> Bool {
    guard progressiveViewModel.loadLocalWindowAroundMessage(
      messageId: messageId,
      publish: false
    ) else { return false }

    rebuildSections()
    callback?(.reload(animated: false))
    return true
  }

  /// Replaces the window with the one around the unread line once its history is cached.
  /// False, leaving the rows alone, when the cache still can't show the line.
  @discardableResult
  public func loadUnreadOpeningWindowAsync(boundary: Int64) async throws -> Bool {
    guard try await progressiveViewModel.loadUnreadOpeningWindowAsync(boundary: boundary) else { return false }
    rebuildSections()
    callback?(.reload(animated: false))
    return true
  }

  @discardableResult
  public func loadLatestWindowAsync() async throws -> Bool {
    guard try await progressiveViewModel.loadLatestWindowAsync() else { return false }
    rebuildSections()
    callback?(.reload(animated: false))
    return true
  }

  public func setAtBottom(_ atBottom: Bool) {
    progressiveViewModel.setAtBottom(atBottom)
  }

  public func setHistoryAnchor(_ messageID: Int64) {
    progressiveViewModel.setHistoryAnchor(messageID)
  }

  public func setCollapsedMaxId(_ collapsedMaxId: Int64?) {
    guard self.collapsedMaxId != collapsedMaxId else { return }
    self.collapsedMaxId = collapsedMaxId
    progressiveViewModel.rowFeed.setCollapsedMaxId(collapsedMaxId)
    rebuildSections()
    callback?(.reload(animated: false))
  }

  @discardableResult
  public func reloadThreadAnchorFromLocal() -> Bool {
    progressiveViewModel.reloadThreadAnchorFromLocal()
  }

  public func ensureThreadAnchorCached() {
    progressiveViewModel.ensureThreadAnchorCached()
  }

  public func cancelThreadAnchorHydration() {
    progressiveViewModel.cancelThreadAnchorHydration()
  }

  public func dispose() {
    progressiveViewModel.dispose()
    callback = nil
  }

  // MARK: - Section Management

  private func rebuildSections() {
    sections = groupMessagesByDay(visibleMessages)
  }

  private var visibleMessages: [FullMessage] {
    guard let collapsedMaxId else { return progressiveViewModel.messages }
    return progressiveViewModel.messages.filter { message in
      let messageId = message.message.messageId
      return messageId <= 0 || messageId > collapsedMaxId
    }
  }

  private func publishBatchSectionChange(previousSectionsSet: Set<Date>) {
    let newSectionsSet = Set(sections.map(\.date))
    if previousSectionsSet != newSectionsSet {
      let changedSections = sections.filter { !previousSectionsSet.contains($0.date) }
      callback?(.sectionsChanged(sections: changedSections))
    } else if let section = sections.last {
      callback?(.sectionsChanged(sections: [section]))
    } else {
      callback?(.reload(animated: false))
    }
  }

  /// Keep section sorting aligned with MessagesProgressiveViewModel so same-second
  /// messages remain deterministic across reloads and incremental updates.
  static func sortMessagesForSection(_ messages: [FullMessage]) -> [FullMessage] {
    MessagesProgressiveViewModel.stableSortedMessages(messages, reversed: true)
  }

  private static func isNewerMessage(_ lhs: FullMessage, than rhs: FullMessage) -> Bool {
    MessagesProgressiveViewModel.isNewerMessage(lhs, than: rhs)
  }

  private static func orderedNewMessages(
    from newMessages: [FullMessage],
    in dayMessages: [FullMessage]
  ) -> [FullMessage] {
    let newIds = Set(newMessages.map(\.id))
    return dayMessages.filter { newIds.contains($0.id) }
  }

  private static func areMessagesAtSectionHead(
    _ newMessages: [FullMessage],
    in dayMessages: [FullMessage]
  ) -> Bool {
    guard !newMessages.isEmpty, dayMessages.count >= newMessages.count else { return false }

    let newIds = Set(newMessages.map(\.id))
    return dayMessages.prefix(newMessages.count).allSatisfy { newIds.contains($0.id) }
  }

  private func groupMessagesByDay(_ messages: [FullMessage]) -> [MessageSection] {
    let grouped = Dictionary(grouping: messages) { message in
      Self.calendar.startOfDay(for: message.message.date)
    }

    let sortedKeys = grouped.keys.sorted { $0 > $1 } // Most recent first for reversed collection

    return sortedKeys.map { dayStart in
      let dayMessages = grouped[dayStart] ?? []
      let dayString = formatDateForSection(dayStart)

      // Sort messages within the day (newest first for reversed collection)
      let sortedMessages = Self.sortMessagesForSection(dayMessages)

      return MessageSection(
        date: dayStart,
        dayString: dayString,
        messages: sortedMessages
      )
    }
  }

  private func formatDateForSection(_ date: Date) -> String {
    let messageDay = Self.calendar.startOfDay(for: date)
    let today = Date()
    let todayStartOfDay = Self.calendar.startOfDay(for: today)
    let yesterdayStartOfDay = Self.calendar.date(byAdding: .day, value: -1, to: todayStartOfDay)!
    let currentYear = Self.calendar.component(.year, from: today)

    if Self.calendar.isDate(messageDay, inSameDayAs: todayStartOfDay) {
      return "Today"
    } else if Self.calendar.isDate(messageDay, inSameDayAs: yesterdayStartOfDay) {
      return "Yesterday"
    } else {
      let messageYear = Self.calendar.component(.year, from: messageDay)
      let formatter = messageYear == currentYear ? Self.currentYearFormatter : Self.otherYearFormatter
      return formatter.string(from: date)
    }
  }

  // MARK: - Change Set Conversion

  public enum SectionedMessagesChangeSet {
    case reload(animated: Bool?)
    case sectionsChanged(sections: [MessageSection])
    case messagesUpdated(sectionIndex: Int, messageIds: [Int64], animated: Bool?)
    case messagesAdded(sectionIndex: Int, messageIds: [Int64])
    case messagesDeleted(sectionIndex: Int, messageIds: [Int64])
    case multiSectionUpdate(sections: [MessageSection]) // For when changes span multiple sections
  }

  private func convertToSectionedChangeSet(
    from update: MessagesProgressiveViewModel
      .MessagesChangeSet
  ) -> SectionedMessagesChangeSet {
    // Keep collapsed-history structural changes conservative, but derive head additions and
    // same-item updates from the rebuilt visible projection. This preserves the normal send
    // animation path without translating raw indexes through the clear boundary.
    if collapsedMaxId != nil {
      rebuildSections()
      switch update {
        case let .added(newMessages, _):
          return incrementalHeadAddition(from: newMessages) ?? .reload(animated: false)
        case let .updated(updatedMessages, _, animated):
          let messageIds = updatedMessages.map(\.id)
          if let sectionIndex = singleSectionIndex(containingAll: messageIds) {
            return .messagesUpdated(
              sectionIndex: sectionIndex,
              messageIds: messageIds,
              animated: animated
            )
          }
        case .reload, .deleted:
          break
      }
      return .reload(animated: false)
    }

    switch update {
      case let .reload(animated):
        rebuildSections()
        return .reload(animated: animated)

      case let .added(newMessages, _):
        // Determine which days the new messages belong to
        let newMessagesByDay = Dictionary(grouping: newMessages) { message in
          Self.calendar.startOfDay(for: message.message.date)
        }

        _ = sections.count
        var sectionsChanged = false

        // Check if we need new sections
        for dayStart in newMessagesByDay.keys {
          if !sections.contains(where: { Self.calendar.isDate($0.date, inSameDayAs: dayStart) }) {
            sectionsChanged = true
            break
          }
        }

        if sectionsChanged {
          // Rebuild the section projection, but keep a single newest-day addition on the
          // incremental path. The iOS message list can then insert the missing section while
          // preserving its existing compose-to-bubble animation transaction.
          rebuildSections()
          if let incrementalAddition = incrementalHeadAddition(from: newMessages) {
            return incrementalAddition
          }
          return .sectionsChanged(sections: sections)
        } else {
          // All messages fit into existing sections, add incrementally
          var affectedSections: Set<Int> = []
          var requiresFullReload = false

          for (dayStart, dayMessages) in newMessagesByDay {
            if let sectionIndex = sections.firstIndex(where: { Self.calendar.isDate($0.date, inSameDayAs: dayStart) }),
               sectionIndex >= 0, sectionIndex < sections.count
            {
              // Add messages to existing section with bounds checking
              let sortedMessages = Self.sortMessagesForSection(dayMessages)
              let orderedDayMessages = progressiveViewModel.messages.filter {
                Self.calendar.isDate($0.message.date, inSameDayAs: dayStart)
              }
              let orderedNewMessages = Self.orderedNewMessages(
                from: dayMessages,
                in: orderedDayMessages
              )
              let messagesToPrepend = orderedNewMessages.isEmpty ? sortedMessages : orderedNewMessages

              // Determine insertion point based on message dates
              // For reversed collection view: newest messages go at index 0
              let existingMessages = sections[sectionIndex].messages
              if existingMessages.isEmpty {
                // Empty section, just add all messages
                sections[sectionIndex].messages = messagesToPrepend
              } else {
                // Check if new messages are newer or older than existing ones
                let newestNewMessage = sortedMessages.first
                let newestExistingMessage = existingMessages.first

                if Self.areMessagesAtSectionHead(dayMessages, in: orderedDayMessages) {
                  // Progressive updates already inserted these messages at the section head.
                  // Keep that ordering so optimistic sends don't fall back to a full reload when
                  // their temporary ids/global ids sort behind same-second messages.
                  sections[sectionIndex].messages.insert(contentsOf: messagesToPrepend, at: 0)
                } else if let newestNewMessage, let newestExistingMessage,
                          Self.isNewerMessage(newestNewMessage, than: newestExistingMessage)
                {
                  // New messages are newer, insert at beginning
                  sections[sectionIndex].messages.insert(contentsOf: sortedMessages, at: 0)
                } else {
                  // New messages are older than the section head. The collection-view incremental
                  // path only supports prepending for `.messagesAdded`, so trigger a full reload
                  // instead of risking snapshot/model order drift.
                  sections[sectionIndex].messages.append(contentsOf: sortedMessages)
                  sections[sectionIndex].messages = Self.sortMessagesForSection(sections[sectionIndex].messages)
                  requiresFullReload = true
                }
              }

              affectedSections.insert(sectionIndex)
            } else {
              log.warning("Could not find valid section for date: \(dayStart)")
            }
          }

          if requiresFullReload {
            return .multiSectionUpdate(sections: sections)
          }

          if affectedSections.count == 1, let singleSection = affectedSections.first {
            // Single section affected - use specific changeset
            let newIds = Set(newMessages.map(\.id))
            let messageIds = sections[singleSection].messages
              .filter { newIds.contains($0.id) }
              .map(\.id)
            return .messagesAdded(sectionIndex: singleSection, messageIds: messageIds)
          } else if affectedSections.count > 1 {
            // Multiple sections affected - use multi-section update
            return .multiSectionUpdate(sections: sections)
          } else {
            // No sections found - fallback to full rebuild
            rebuildSections()
            return .sectionsChanged(sections: sections)
          }
        }

      case let .deleted(deletedIds, _):
        // Find which section contains the deleted messages before deletion
        let sectionIndex = findSectionContaining(messageIds: deletedIds)

        // Remove messages from sections with bounds checking
        for sectionIdx in sections.indices {
          guard sectionIdx >= 0, sectionIdx < sections.count else {
            log.warning("Invalid section index during deletion: \(sectionIdx)")
            continue
          }
          sections[sectionIdx].messages.removeAll { message in
            deletedIds.contains(message.id)
          }
        }

        // Remove empty sections
        let sectionsBeforeRemoval = sections.count
        sections.removeAll { $0.messages.isEmpty }
        let sectionsAfterRemoval = sections.count

        if sectionsBeforeRemoval != sectionsAfterRemoval {
          log.trace("Removed \(sectionsBeforeRemoval - sectionsAfterRemoval) empty sections")
          // Sections were removed, need to rebuild the collection view
          return .sectionsChanged(sections: sections)
        }

        return .messagesDeleted(sectionIndex: sectionIndex ?? 0, messageIds: deletedIds)

      case let .updated(updatedMessages, _, animated):
        // Find messages and update them in place
        let messageUpdates = Dictionary(uniqueKeysWithValues: updatedMessages.map { ($0.id, $0) })
        var updatedSectionIndex: Int?

        for sectionIdx in sections.indices {
          for messageIdx in sections[sectionIdx].messages.indices {
            let messageId = sections[sectionIdx].messages[messageIdx].id
            if let updatedMessage = messageUpdates[messageId] {
              sections[sectionIdx].messages[messageIdx] = updatedMessage
              updatedSectionIndex = sectionIdx
            }
          }
        }

        let messageIds = updatedMessages.map(\.id)
        if let sectionIndex = updatedSectionIndex {
          return .messagesUpdated(sectionIndex: sectionIndex, messageIds: messageIds, animated: animated)
        } else {
          // Fallback to full rebuild if messages not found
          rebuildSections()
          return .sectionsChanged(sections: sections)
        }
    }
  }

  private func findSectionContaining(messageIds: [Int64]) -> Int? {
    for (sectionIndex, section) in sections.enumerated() {
      let sectionMessageIds = Set(section.messages.map(\.id))
      if messageIds.contains(where: { sectionMessageIds.contains($0) }) {
        return sectionIndex
      }
    }
    return nil
  }

  private func singleSectionIndex(containingAll messageIds: [Int64]) -> Int? {
    guard !messageIds.isEmpty else { return nil }
    var matchingSectionIndex: Int?
    for messageId in Set(messageIds) {
      guard let sectionIndex = sections.firstIndex(where: { section in
        section.messages.contains(where: { $0.id == messageId })
      }) else {
        return nil
      }
      if let matchingSectionIndex, matchingSectionIndex != sectionIndex {
        return nil
      }
      matchingSectionIndex = sectionIndex
    }
    return matchingSectionIndex
  }

  private func incrementalHeadAddition(
    from newMessages: [FullMessage]
  ) -> SectionedMessagesChangeSet? {
    guard !newMessages.isEmpty else { return nil }
    let newIds = Set(newMessages.map(\.id))
    guard newIds.count == newMessages.count else { return nil }
    guard newMessages.allSatisfy({ message in
      guard let collapsedMaxId else { return true }
      let messageId = message.message.messageId
      return messageId <= 0 || messageId > collapsedMaxId
    }) else {
      return nil
    }

    let addedDays = Set(newMessages.map { Self.calendar.startOfDay(for: $0.message.date) })
    guard addedDays.count == 1,
          let addedDay = addedDays.first,
          let newestSection = sections.first,
          Self.calendar.isDate(newestSection.date, inSameDayAs: addedDay)
    else {
      return nil
    }

    let visibleDayMessages = visibleMessages.filter {
      Self.calendar.isDate($0.message.date, inSameDayAs: addedDay)
    }
    guard Self.areMessagesAtSectionHead(newMessages, in: visibleDayMessages) else { return nil }

    let messageIds = newestSection.messages
      .filter { newIds.contains($0.id) }
      .map(\.id)
    guard messageIds.count == newIds.count else { return nil }
    return .messagesAdded(sectionIndex: 0, messageIds: messageIds)
  }

  // MARK: - Section Helpers

  public func message(at indexPath: IndexPath) -> FullMessage? {
    guard indexPath.section >= 0,
          indexPath.section < sections.count,
          indexPath.item >= 0,
          indexPath.item < sections[indexPath.section].messages.count
    else {
      log
        .warning(
          "Invalid index path: section=\(indexPath.section), item=\(indexPath.item), sectionsCount=\(sections.count)"
        )
      return nil
    }
    return sections[indexPath.section].messages[indexPath.item]
  }

  public func numberOfSections() -> Int {
    sections.count
  }

  public func numberOfItems(in section: Int) -> Int {
    guard section >= 0, section < sections.count else {
      if section < 0 || section >= sections.count {
        log.warning("Invalid section index: \(section), sectionsCount=\(sections.count)")
      }
      return 0
    }
    return sections[section].messages.count
  }

  public func section(at index: Int) -> MessageSection? {
    guard index >= 0, index < sections.count else {
      if index < 0 || index >= sections.count {
        log.warning("Invalid section index: \(index), sectionsCount=\(sections.count)")
      }
      return nil
    }
    return sections[index]
  }

  public func section(for date: Date) -> MessageSection? {
    sections.first { Self.calendar.isDate($0.date, inSameDayAs: date) }
  }
}
