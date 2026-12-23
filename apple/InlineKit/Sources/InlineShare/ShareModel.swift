import Auth
import CoreGraphics
import Foundation
import ImageIO
import InlineKit
import InlineSharedSnapshot
import Logger
import Observation
import RealtimeV2

/// One share, from the sheet opening to its last message.
@MainActor
@Observable
public final class ShareModel {
  public enum Phase: Sendable, Equatable {
    case choosing
    case sending
    case sent
  }

  /// A shared file as the picker shows it. It gains a picture and size once the file is read.
  public struct FilePreview: Identifiable, Sendable {
    public let id: UUID
    public var kind: ShareFileKind
    public var name: String
    public var byteCount: Int64?
    /// Seconds, for a video.
    public var duration: Int?
    public var thumbnail: CGImage?
    /// Why this file won't be sent.
    public var problem: String?
  }

  public private(set) var phase = Phase.choosing
  /// Nil until the sharing app has handed it over.
  public private(set) var content: ShareContent?
  public private(set) var files: [FilePreview] = []
  public private(set) var progress: ShareProgress?
  /// Nil until it is known.
  public private(set) var isSignedOut: Bool?
  public var failure: ShareFailure?

  private var readingNotices: [String] = []
  /// What the person should know before they send.
  public var notices: [String] { readingNotices + files.compactMap(\.problem) }

  /// Files start uploading while the person picks a chat. Only when the app has said they may.
  @ObservationIgnored private let uploadsBeforeSend: Bool
  /// Without chats there is nowhere to send, so nothing is read or uploaded.
  @ObservationIgnored private let hasChats: Bool
  @ObservationIgnored private let makeTransport: @Sendable (ShareWorkspace) -> any ShareTransport
  @ObservationIgnored private let makePreparer: @Sendable (ShareWorkspace) -> any ShareFilePreparing
  @ObservationIgnored private let makeWorkspace: @Sendable () throws -> ShareWorkspace
  @ObservationIgnored private let signIn: @Sendable () async -> Bool
  @ObservationIgnored private var workspace: ShareWorkspace?
  @ObservationIgnored private var delivery: ShareDelivery?
  @ObservationIgnored private var openTask: Task<Void, Never>?
  @ObservationIgnored private var sendTask: Task<Void, any Error>?
  @ObservationIgnored private var isOver = false
  /// Files to send without: too large, or the person chose to go on without them.
  private var leftOut: Set<UUID> = []
  @ObservationIgnored private var failedFile: UUID?
  @ObservationIgnored private let log = Log.scoped("ShareModel")

  /// `shared`: what the app wrote for the extension, if anything.
  public convenience init(shared: ShareExtensionData?) {
    self.init(
      shared: shared,
      makeTransport: { RealtimeShareTransport(workspace: $0) },
      makePreparer: { ShareFilePreparer(workspace: $0) },
      signIn: {
        // The app may have signed in since this process last read the keychain.
        if !Auth.shared.getIsLoggedIn() { await Auth.shared.refreshFromStorage() }
        return Auth.shared.getIsLoggedIn()
      }
    )
  }

  init(
    shared: ShareExtensionData?,
    makeTransport: @escaping @Sendable (ShareWorkspace) -> any ShareTransport,
    makePreparer: @escaping @Sendable (ShareWorkspace) -> any ShareFilePreparing,
    makeWorkspace: @escaping @Sendable () throws -> ShareWorkspace = { try ShareWorkspace() },
    signIn: @escaping @Sendable () async -> Bool
  ) {
    uploadsBeforeSend = shared?.uploadsBeforeSend == true
    hasChats = shared?.chats.isEmpty == false
    self.makeTransport = makeTransport
    self.makePreparer = makePreparer
    self.makeWorkspace = makeWorkspace
    self.signIn = signIn
  }

  // MARK: Opening

  /// Reads what was shared, connects, and starts on the files. Without chats it only finds out
  /// what to tell the person.
  public func open(_ items: [NSExtensionItem]) {
    guard openTask == nil, !isOver else { return }
    guard hasChats else {
      openTask = Task { await checkSignIn() }
      return
    }
    let shared = items.map {
      ShareContentReader.SharedItem(text: $0.attributedContentText?.string, attachments: $0.attachments ?? [])
    }
    openTask = Task {
      let reading = await ShareContentReader.read(shared)
      await start(with: reading)
    }
  }

  private func checkSignIn() async { isSignedOut = !(await signIn()) }

  func start(with reading: ShareContentReader.Reading) async {
    guard !isOver else { return }
    content = reading.content
    files = reading.content.files.map { FilePreview(id: $0.id, kind: $0.kind, name: $0.name) }
    readingNotices = Self.notices(for: reading)
    guard !reading.content.isEmpty else { return }

    await checkSignIn()
    guard isSignedOut == false, !isOver else { return }
    // If this fails (a full disk), Send tries again and says so.
    try? await prepareDelivery(of: reading.content).start()
  }

  private func prepareDelivery(of content: ShareContent) throws -> ShareDelivery {
    if let delivery { return delivery }
    let workspace = try makeWorkspace()
    let delivery = ShareDelivery(
      files: content.files,
      transport: makeTransport(workspace),
      preparer: makePreparer(workspace),
      uploadsBeforeSend: uploadsBeforeSend,
      onPreview: { [weak self] preview in
        let thumbnail = Self.thumbnail(for: preview)
        Task { @MainActor in self?.show(preview, thumbnail: thumbnail) }
      },
      onProgress: { [weak self] progress in
        Task { @MainActor in self?.show(progress) }
      }
    )
    self.workspace = workspace
    self.delivery = delivery
    return delivery
  }

  // MARK: Sending

  public var canSend: Bool { phase == .choosing && isSignedOut == false && hasSomethingToSend }

  private var hasSomethingToSend: Bool {
    guard let content else { return false }
    return !content.texts.isEmpty || !content.links.isEmpty || files.contains { !leftOut.contains($0.id) }
  }

  /// Returns the chats that have everything. If some don't, `failure` says why, and sending again
  /// delivers only what is missing.
  @discardableResult
  public func send(caption: String, to chats: [SharedChat], withoutFailedFile: Bool = false) async -> Set<Int64> {
    if withoutFailedFile, let failedFile { leaveOut(failedFile) }
    guard canSend, !isOver, let content else { return [] }
    let destinations = chats.compactMap(ShareDelivery.Destination.init)
    guard !destinations.isEmpty else { return [] }

    failure = nil
    let delivery: ShareDelivery
    do {
      delivery = try prepareDelivery(of: content)
    } catch {
      log.error("Couldn't start a share", error: error)
      failure = ShareFailure(error)
      return []
    }
    phase = .sending
    progress = nil
    let text = content.messageText(caption: caption)
    failedFile = nil
    let task = Task { [leftOut] in try await delivery.send(text: text, to: destinations, leavingOut: leftOut) }
    sendTask = task
    // Keeps going for a while if the person switches apps or locks the phone.
    let result = await ShareBackgroundTime.run(reason: "Sending a share") { await task.result }
    sendTask = nil
    guard !isOver else { return [] }

    switch result {
    case .success:
      phase = .sent
      return Set(destinations.map(\.chatID))
    case let .failure(error):
      phase = .choosing
      if error is CancellationError { return [] }
      let partial = error as? ShareDeliveryError
      let cause = partial?.underlying ?? error
      log.error("Couldn't deliver a share", error: cause)
      failedFile = partial?.fileID
      var failure = ShareFailure(
        cause,
        fileName: files.first { $0.id == failedFile }?.name,
        deliveredCount: partial?.delivered.count ?? 0,
        chatCount: destinations.count
      )
      if let failedFile, ShareFailure.isAboutFile(cause) {
        // Something wrong with one file shouldn't hold the others back.
        failure.canLeaveFileOut = !content.texts.isEmpty || !content.links.isEmpty
          || files.contains { $0.id != failedFile && !leftOut.contains($0.id) }
      }
      self.failure = failure
      return partial?.delivered ?? []
    }
  }

  private func leaveOut(_ id: UUID) {
    leftOut.insert(id)
    guard let index = files.firstIndex(where: { $0.id == id }), files[index].problem == nil else { return }
    files[index].problem = String(localized: "\(files[index].name) won't be sent.")
  }

  /// Ends the share: after it was sent, or to drop it. The sheet doesn't wait for this. What the
  /// server already got of an unsent share is deleted here if there is time, else by the app.
  public func end() {
    guard !isOver else { return }
    isOver = true
    openTask?.cancel()
    sendTask?.cancel()
    let (delivery, workspace) = (delivery, workspace)
    Task.detached(priority: .userInitiated) {
      await ShareBackgroundTime.run(reason: "Cleaning up a share") {
        await delivery?.end()
        workspace?.remove()
      }
    }
  }

  // MARK: Updates

  private func show(_ progress: ShareProgress) {
    guard phase == .sending else { return }
    var progress = progress
    // Updates can arrive out of order, and progress never goes back.
    progress.fraction = max(progress.fraction, self.progress?.fraction ?? 0)
    self.progress = progress
  }

  private func show(_ preview: ShareFilePreview, thumbnail: CGImage?) {
    guard let index = files.firstIndex(where: { $0.id == preview.fileID }) else { return }
    switch preview.result {
    case let .success(file):
      files[index].problem = nil
      files[index].kind = file.kind
      files[index].name = file.name
      files[index].byteCount = file.byteCount
      files[index].duration = file.video?.isAnimated == true ? nil : file.video?.duration
      files[index].thumbnail = thumbnail
    case let .failure(error):
      // Send tries again. A file that is too large stays so, and goes no further.
      if case let ShareError.tooLarge(name, limit) = error {
        let limit = limit.formatted(.byteCount(style: .file))
        files[index].problem = String(localized: "\(name) is too large and won't be sent. The limit is \(limit).")
        leftOut.insert(preview.fileID)
      }
    }
  }

  private nonisolated static func thumbnail(for preview: ShareFilePreview) -> CGImage? {
    guard case let .success(file) = preview.result else { return nil }
    let source: CGImageSource? = if let thumbnail = file.thumbnail {
      CGImageSourceCreateWithData(thumbnail as CFData, nil)
    } else if file.kind == .photo {
      CGImageSourceCreateWithURL(file.url as CFURL, nil)
    } else {
      nil
    }
    return source.flatMap {
      CGImageSourceCreateThumbnailAtIndex($0, 0, [
        kCGImageSourceCreateThumbnailFromImageAlways: true,
        kCGImageSourceThumbnailMaxPixelSize: 360,
        kCGImageSourceShouldCacheImmediately: true,
      ] as CFDictionary)
    }
  }

  private static func notices(for reading: ShareContentReader.Reading) -> [String] {
    var notices: [String] = []
    if reading.skippedFiles > 0 {
      notices.append(String(localized: "Only the first \(ShareContentReader.maximumFiles) files will be sent."))
    }
    if reading.skippedLinks > 0 {
      notices.append(String(localized: "Only the first \(ShareContentReader.maximumLinks) links will be sent."))
    }
    if reading.unsupported > 0 {
      notices.append(String(localized: "\(reading.unsupported) unsupported items skipped."))
    }
    return notices
  }
}

extension ShareDelivery.Destination {
  init?(_ chat: SharedChat) {
    if let userID = chat.peerUserId {
      self.init(chatID: chat.id, peer: Peer.user(id: userID).toInputPeer())
    } else if let threadID = chat.peerThreadId {
      self.init(chatID: chat.id, peer: Peer.thread(id: threadID).toInputPeer())
    } else {
      return nil
    }
  }
}
