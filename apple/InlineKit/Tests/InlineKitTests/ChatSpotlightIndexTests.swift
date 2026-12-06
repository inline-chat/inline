import CoreSpotlight
import Foundation
import ImageIO
import InlineAvatarCore
import Testing
import UniformTypeIdentifiers

@testable import InlineKit

@Suite("Chat Spotlight index")
struct ChatSpotlightIndexTests {
  private let calendar: Calendar = {
    var calendar = Calendar(identifier: .gregorian)
    calendar.timeZone = TimeZone(identifier: "UTC")!
    return calendar
  }()

  @Test("identifiers round-trip and open only for their own account")
  func identifiers() {
    let dm = ChatSpotlightID.make(accountID: 7, peer: .user(id: 42))
    let thread = ChatSpotlightID.make(accountID: 7, peer: .thread(id: 900))
    #expect(dm == "chat1:7:u42")
    #expect(thread == "chat1:7:t900")
    #expect(ChatSpotlightID.parse(dm)?.peer == .user(id: 42))
    #expect(ChatSpotlightID.parse(thread)?.accountID == 7)

    #expect(ChatSpotlightID.deepLink(forIdentifier: dm, currentUserID: 7) == .user(id: 42))
    #expect(ChatSpotlightID.deepLink(forIdentifier: thread, currentUserID: 7) == .chat(id: 900))
    #expect(ChatSpotlightID.deepLink(forIdentifier: thread, currentUserID: 8) == nil)
    #expect(ChatSpotlightID.deepLink(forIdentifier: thread, currentUserID: nil) == nil)

    for bad in ["", "chat1:7", "chat1:7:x1", "chat1:0:t1", "chat1:7:t0", "chat1:7:t", "v1:7:9", "chat1:7:t1:2"] {
      #expect(ChatSpotlightID.parse(bad) == nil, "\(bad)")
    }
  }

  @Test("a Spotlight activity resolves to the chat link")
  func activity() {
    let activity = NSUserActivity(activityType: CSSearchableItemActionType)
    activity.userInfo = [CSSearchableItemActivityIdentifier: "chat1:3:t11"]
    #expect(ChatSpotlightID.deepLink(for: activity, currentUserID: 3) == .chat(id: 11))

    let other = NSUserActivity(activityType: "chat.inline.other")
    other.userInfo = [CSSearchableItemActivityIdentifier: "chat1:3:t11"]
    #expect(ChatSpotlightID.deepLink(for: other, currentUserID: 3) == nil)
  }

  @Test("entries carry names and context, skip archived chats, and round dates to the day")
  func entries() throws {
    let entries = ChatSpotlightEntry.entries(
      from: [
        dm(id: 1, name: "Dena", username: "dena", date: 1_000_000),
        thread(id: 2, title: "Launch", emoji: "🚀", space: "Acme", date: 2_000_000),
        thread(id: 3, title: "Old", space: nil, date: 3_000_000, archived: true),
      ],
      calendar: calendar
    )
    #expect(entries.count == 2)

    let person = try #require(entries.first { $0.peer == .user(id: 1) })
    #expect(person.title == "Dena")
    #expect(person.subtitle == "@dena")
    #expect(person.keywords == ["dena"])
    #expect(person.lastUsedDay == calendar.startOfDay(for: Date(timeIntervalSince1970: 1_000_000)))

    let launch = try #require(entries.first { $0.peer == .thread(id: 2) })
    #expect(launch.title == "🚀 Launch")
    #expect(launch.subtitle == "Acme")
    #expect(launch.keywords == ["Acme"])
  }

  @Test("fingerprints change with what Spotlight shows and stay put within a day")
  func fingerprints() {
    let morning = entry(1, title: "A", day: 0)
    #expect(morning.fingerprint == entry(1, title: "A", day: 0).fingerprint)
    #expect(morning.fingerprint != entry(1, title: "B", day: 0).fingerprint)
    #expect(morning.fingerprint != entry(1, title: "A", day: 1).fingerprint)
    #expect(entry(1, title: "ab", subtitle: "c", day: 0).fingerprint != entry(1, title: "a", subtitle: "bc", day: 0).fingerprint)
  }

  @Test("the first update and an account change replace everything")
  func fullPlans() {
    let now = Date(timeIntervalSince1970: 10_000_000)
    let entries = [entry(1, title: "A", day: 2), entry(2, title: "B", day: 1)]

    let first = ChatSpotlightIndex.plan(entries: entries, accountID: 5, previous: nil, now: now)
    #expect(first.deleteEverything)
    #expect(first.upserts == ["chat1:5:t1", "chat1:5:t2"])
    #expect(first.state.fullIndexDate == now)

    let switched = ChatSpotlightIndex.plan(entries: entries, accountID: 6, previous: first.state, now: now)
    #expect(switched.deleteEverything)
    #expect(switched.upserts == ["chat1:6:t1", "chat1:6:t2"])

    #expect(first.start.fingerprints.isEmpty)
    #expect(first.state.fingerprints.count == 2)
  }

  @Test("the weekly pass writes everything again in place and drops removed chats")
  func weeklyPlan() {
    let now = Date(timeIntervalSince1970: 10_000_000)
    let first = ChatSpotlightIndex.plan(
      entries: [entry(1, title: "A", day: 2), entry(2, title: "B", day: 1)],
      accountID: 5, previous: nil, now: now
    )
    let later = now.addingTimeInterval(ChatSpotlightIndex.fullReindexInterval + 1)
    let weekly = ChatSpotlightIndex.plan(
      entries: [entry(1, title: "A", day: 2), entry(3, title: "C", day: 3)],
      accountID: 5, previous: first.state, now: later
    )
    #expect(!weekly.deleteEverything)
    #expect(weekly.upserts == ["chat1:5:t3", "chat1:5:t1"])
    #expect(weekly.deletions == ["chat1:5:t2"])
    #expect(weekly.start.pending == ["chat1:5:t1"])
    #expect(weekly.start.fullIndexDate == later)
    #expect(weekly.state.pending == nil)
  }

  @Test("a long pass stops at its time budget and later updates continue it")
  func resumesAcrossUpdates() async throws {
    let stateURL = FileManager.default.temporaryDirectory
      .appendingPathComponent("spotlight-test-\(UUID().uuidString).plist")
    defer { try? FileManager.default.removeItem(at: stateURL) }
    let writer = RecordingSpotlightWriter()
    let count = ChatSpotlightIndex.batchSize * 2 + 7
    let entries = (1 ... count).map { entry(Int64($0), title: "T\($0)", day: $0) }

    let index = ChatSpotlightIndex(profile: "test", stateURL: stateURL, writer: writer, budget: .zero)
    await index.update(entries: entries, accountID: 1)
    #expect(await writer.domainDeletes == 1)
    #expect(await writer.batches.map(\.count) == [ChatSpotlightIndex.batchSize])
    #expect(await writer.batches.first?.first == "chat1:1:t\(count)")

    // A fresh instance reads the saved progress, as after a relaunch.
    let relaunched = ChatSpotlightIndex(profile: "test", stateURL: stateURL, writer: writer, budget: .zero)
    await relaunched.update(entries: entries, accountID: 1)
    await relaunched.update(entries: entries, accountID: 1)
    await relaunched.update(entries: entries, accountID: 1)
    #expect(await writer.domainDeletes == 1)
    #expect(await writer.batches.map(\.count) == [ChatSpotlightIndex.batchSize, ChatSpotlightIndex.batchSize, 7])
    #expect(Set(await writer.batches.joined()).count == count)
  }

  @Test("a cancelled update keeps what it wrote")
  func cancelledUpdate() async throws {
    let stateURL = FileManager.default.temporaryDirectory
      .appendingPathComponent("spotlight-test-\(UUID().uuidString).plist")
    defer { try? FileManager.default.removeItem(at: stateURL) }
    let writer = RecordingSpotlightWriter(cancelAfterBatches: 1)
    let count = ChatSpotlightIndex.batchSize * 3
    let entries = (1 ... count).map { entry(Int64($0), title: "T\($0)", day: $0) }

    let index = ChatSpotlightIndex(profile: "test", stateURL: stateURL, writer: writer, budget: .seconds(60))
    let (started, start) = AsyncStream<Void>.makeStream()
    let task = Task {
      for await _ in started { break }
      await index.update(entries: entries, accountID: 1)
    }
    await writer.setCancel { task.cancel() }
    start.yield()
    await task.value
    #expect(await writer.batches.count == 1)

    await index.update(entries: entries, accountID: 1)
    #expect(await writer.domainDeletes == 1)
    #expect(await writer.batches.count == 3)
    #expect(Set(await writer.batches.joined()).count == count)
  }

  @Test("later updates send only changed and removed chats")
  func incrementalPlans() {
    let now = Date(timeIntervalSince1970: 10_000_000)
    let first = ChatSpotlightIndex.plan(
      entries: [entry(1, title: "A", day: 3), entry(2, title: "B", day: 2), entry(3, title: "C", day: 1)],
      accountID: 5, previous: nil, now: now
    )

    let same = ChatSpotlightIndex.plan(
      entries: [entry(1, title: "A", day: 3), entry(2, title: "B", day: 2), entry(3, title: "C", day: 1)],
      accountID: 5, previous: first.state, now: now.addingTimeInterval(60)
    )
    #expect(!same.deleteEverything)
    #expect(same.upserts.isEmpty)
    #expect(same.deletions.isEmpty)
    #expect(same.state.fullIndexDate == now)

    let changed = ChatSpotlightIndex.plan(
      entries: [entry(1, title: "A renamed", day: 3), entry(3, title: "C", day: 1), entry(4, title: "D", day: 4)],
      accountID: 5, previous: first.state, now: now.addingTimeInterval(60)
    )
    #expect(!changed.deleteEverything)
    #expect(changed.upserts == ["chat1:5:t4", "chat1:5:t1"])
    #expect(changed.deletions == ["chat1:5:t2"])
  }

  @Test("only the most recent chats are kept")
  func cap() {
    let count = ChatSpotlightIndex.maximumItems + 5
    let entries = (1 ... count).map { entry(Int64($0), title: "T\($0)", day: $0) }
    let plan = ChatSpotlightIndex.plan(entries: entries, accountID: 1, previous: nil, now: Date())
    #expect(plan.upserts.count == ChatSpotlightIndex.maximumItems)
    #expect(plan.upserts.first == "chat1:1:t\(count)")
    #expect(!plan.upserts.contains("chat1:1:t1"))
  }

  @Test("direct messages show the photo, initials or nothing; threads their emoji")
  func avatars() throws {
    var withPhoto = User(id: 1, email: nil, firstName: "Dena", username: "dena")
    withPhoto.profileLocalPath = "spotlight-test-\(UUID().uuidString).png"
    let photoURL = try #require(withPhoto.getLocalURL())
    try FileManager.default.createDirectory(at: photoURL.deletingLastPathComponent(), withIntermediateDirectories: true)
    try #require(Self.pngData(width: 300, height: 200)).write(to: photoURL)
    defer { try? FileManager.default.removeItem(at: photoURL) }
    #expect(ChatSpotlightAvatar(user: withPhoto) == .photo(photoURL))

    var notDownloaded = User(id: 2, email: nil, firstName: "Sam", username: "sam")
    notDownloaded.profilePhotoId = 77
    #expect(ChatSpotlightAvatar(user: notDownloaded) == .none)

    var missingFile = User(id: 3, email: nil, firstName: "Ana", username: "ana")
    missingFile.profileLocalPath = "gone-\(UUID().uuidString).jpg"
    #expect(ChatSpotlightAvatar(user: missingFile) == .none)

    guard case let .initials(identity) = ChatSpotlightAvatar(user: User(id: 4, email: "j@x.co", firstName: "Jo", username: nil))
    else { Issue.record("expected initials"); return }
    #expect(identity.firstName == "Jo")
    #expect(identity.stableIdentifier == "user:4")

    let entries = ChatSpotlightEntry.entries(
      from: [
        dm(id: 4, name: "Jo", username: "jo", date: 1),
        thread(id: 2, title: "Launch", emoji: "🚀", space: "Acme", date: 2),
      ],
      calendar: calendar
    )
    #expect(entries.first { $0.peer == .thread(id: 2) }?.avatar
      == .thread(chatID: 2, emoji: "🚀", title: "Launch", isReplyThread: false))
    if case .initials = entries.first(where: { $0.peer == .user(id: 4) })?.avatar {} else {
      Issue.record("expected initials for a user without a photo")
    }
  }

  @Test("a new picture re-indexes the chat")
  func avatarFingerprints() {
    let base = entry(1, title: "A", day: 0)
    let photo = entry(1, title: "A", day: 0, avatar: .photo(URL(fileURLWithPath: "/a/u1-p1.jpg")))
    let newPhoto = entry(1, title: "A", day: 0, avatar: .photo(URL(fileURLWithPath: "/a/u1-p2.jpg")))
    let emoji = entry(1, title: "A", day: 0, avatar: .thread(chatID: 1, emoji: "🚀", title: "A", isReplyThread: false))
    let otherEmoji = entry(1, title: "A", day: 0, avatar: .thread(chatID: 1, emoji: "🎉", title: "A", isReplyThread: false))
    let fingerprints = Set([base, photo, newPhoto, emoji, otherEmoji].map(\.fingerprint))
    #expect(fingerprints.count == 5)
  }

  @Test("photos become round thumbnails; other avatars go to the renderer")
  func thumbnails() throws {
    let url = FileManager.default.temporaryDirectory.appendingPathComponent("spotlight-\(UUID().uuidString).png")
    try #require(Self.pngData(width: 400, height: 250)).write(to: url)
    defer { try? FileManager.default.removeItem(at: url) }

    let data = try #require(ChatSpotlightIndex.thumbnail(for: .photo(url), renderAvatar: nil))
    let source = try #require(CGImageSourceCreateWithData(data as CFData, nil))
    let image = try #require(CGImageSourceCreateImageAtIndex(source, 0, nil))
    #expect(image.width == ChatSpotlightIndex.thumbnailPixelSize)
    #expect(image.height == ChatSpotlightIndex.thumbnailPixelSize)
    #expect(Self.alpha(of: image, x: 0, y: 0) == 0)
    #expect(Self.alpha(of: image, x: image.width / 2, y: image.height / 2) == 255)

    #expect(ChatSpotlightIndex.thumbnail(for: .photo(URL(fileURLWithPath: "/nope.png")), renderAvatar: nil) == nil)
    #expect(ChatSpotlightIndex.thumbnail(for: .none, renderAvatar: { _, _ in Data([1]) }) == nil)

    let thread = ChatSpotlightAvatar.thread(chatID: 9, emoji: nil, title: "T", isReplyThread: true)
    #expect(ChatSpotlightIndex.thumbnail(for: thread, renderAvatar: nil) == nil)
    let rendered = ChatSpotlightIndex.thumbnail(for: thread) { avatar, size in
      avatar == thread && size == ChatSpotlightIndex.thumbnailPixelSize ? Data([7]) : nil
    }
    #expect(rendered == Data([7]))
  }

  // MARK: Fixtures

  private static func pngData(width: Int, height: Int) -> Data? {
    guard let context = CGContext(
      data: nil, width: width, height: height, bitsPerComponent: 8, bytesPerRow: 0,
      space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
    ) else { return nil }
    context.setFillColor(red: 0.2, green: 0.5, blue: 0.9, alpha: 1)
    context.fill(CGRect(x: 0, y: 0, width: width, height: height))
    guard let image = context.makeImage() else { return nil }
    let data = NSMutableData()
    guard let destination = CGImageDestinationCreateWithData(data, UTType.png.identifier as CFString, 1, nil)
    else { return nil }
    CGImageDestinationAddImage(destination, image, nil)
    return CGImageDestinationFinalize(destination) ? data as Data : nil
  }

  private static func alpha(of image: CGImage, x: Int, y: Int) -> UInt8 {
    var pixel = [UInt8](repeating: 0, count: 4)
    let context = CGContext(
      data: &pixel, width: 1, height: 1, bitsPerComponent: 8, bytesPerRow: 4,
      space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
    )!
    context.draw(image, in: CGRect(x: -x, y: -(image.height - 1 - y), width: image.width, height: image.height))
    return pixel[3]
  }

  private func entry(
    _ id: Int64, title: String, subtitle: String = "", day: Int, avatar: ChatSpotlightAvatar = .none
  ) -> ChatSpotlightEntry {
    ChatSpotlightEntry(
      peer: .thread(id: id),
      title: title,
      subtitle: subtitle,
      keywords: [],
      lastUsedDay: Date(timeIntervalSince1970: TimeInterval(day) * 86400),
      avatar: avatar
    )
  }

  private func dm(id: Int64, name: String, username: String, date: TimeInterval) -> HomeChatListItemSnapshot {
    var dialog = Dialog(optimisticForUserId: id)
    dialog.chatId = id + 100
    return HomeChatListItemSnapshot(
      item: HomeChatItem(
        dialog: dialog,
        user: UserInfo(user: User(id: id, email: nil, firstName: name, username: username)),
        chat: nil, lastMessage: nil, space: nil
      ),
      sortDateOverride: Date(timeIntervalSince1970: date)
    )
  }

  private func thread(
    id: Int64, title: String, emoji: String? = nil, space: String?, date: TimeInterval, archived: Bool = false
  ) -> HomeChatListItemSnapshot {
    let chat = Chat(
      id: id, date: Date(timeIntervalSince1970: date), type: .thread, title: title,
      spaceId: space == nil ? nil : 1, emoji: emoji
    )
    var dialog = Dialog(optimisticForChat: chat)
    dialog.archived = archived
    return HomeChatListItemSnapshot(
      item: HomeChatItem(
        dialog: dialog,
        user: nil,
        chat: chat,
        lastMessage: nil,
        space: space.map { Space(id: 1, name: $0, date: Date()) }
      ),
      sortDateOverride: Date(timeIntervalSince1970: date)
    )
  }
}

private actor RecordingSpotlightWriter: ChatSpotlightWriter {
  private(set) var domainDeletes = 0
  private(set) var batches: [[String]] = []
  private let cancelAfterBatches: Int?
  private var cancel: (@Sendable () -> Void)?

  init(cancelAfterBatches: Int? = nil) {
    self.cancelAfterBatches = cancelAfterBatches
  }

  nonisolated var isAvailable: Bool { true }

  func setCancel(_ cancel: @escaping @Sendable () -> Void) {
    self.cancel = cancel
  }

  func deleteItems(inDomains domains: [String]) async throws {
    domainDeletes += 1
  }

  func deleteItems(_ identifiers: [String]) async throws {}

  func index(_ items: sending [CSSearchableItem]) async throws {
    batches.append(items.map(\.uniqueIdentifier))
    if batches.count == cancelAfterBatches { cancel?() }
  }
}
