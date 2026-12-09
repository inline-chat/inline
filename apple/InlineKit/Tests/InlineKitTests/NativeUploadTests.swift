import Foundation
import CryptoKit
import Darwin
import InlineProtocol
import Testing
import RealtimeV2
@testable import Auth
@testable import InlineKit

private enum SimulatedUploadFailure: Error {
  case responseLost
}

private actor StagedHashProbe {
  private(set) var reads = 0
  func read(at url: URL) throws -> (Int64, Data) {
    reads += 1
    let data = try Data(contentsOf: url)
    return (Int64(data.count), Data(SHA256.hash(data: data)))
  }
}

private actor PendingCancelRPCMock: NativeUploadRPCTransport {
  private(set) var canceled: [Data] = []
  func callUploadRPC(
    method: InlineProtocol.Method, input: RpcCall.OneOf_Input?, timeout: Duration?
  ) async throws -> RpcResult.OneOf_Result? {
    guard method == .cancelUpload, case let .cancelUpload(cancel)? = input else { return nil }
    canceled.append(cancel.uploadID)
    if cancel.uploadID.first == 1 {
      throw RealtimeDirectRpcError.rpcError(errorCode: .badRequest, message: "Expired upload", code: 400)
    }
    return .cancelUpload(CancelUploadResult())
  }
  func count() -> Int { canceled.count }
}

private actor UploadRPCMock: NativeUploadRPCTransport {
  enum PartFailureMode {
    case afterAcceptance
    case beforeAcceptanceOnce
  }

  private let partFailureMode: PartFailureMode
  private let partSize: UInt32
  private let partCount: UInt32
  private let createResponsesLost: Int
  private let finishFailure: UploadFailure?
  private let emptyMissing: Bool
  private let alwaysMissing: Bool
  private let processingForever: Bool
  private let partDelay: Duration
  private var accepted = false
  private var createAttempts = 0
  private var createUploadIDs: [Data] = []
  private var saveAttempts = 0
  private(set) var methods: [InlineProtocol.Method] = []

  init(
    partFailureMode: PartFailureMode = .afterAcceptance,
    partSize: UInt32 = 524_288,
    partCount: UInt32 = 1,
    createResponsesLost: Int = 0,
    finishFailure: UploadFailure? = nil,
    emptyMissing: Bool = false,
    alwaysMissing: Bool = false,
    processingForever: Bool = false,
    partDelay: Duration = .zero
  ) {
    self.partFailureMode = partFailureMode
    self.partSize = partSize
    self.partCount = partCount
    self.createResponsesLost = createResponsesLost
    self.finishFailure = finishFailure
    self.emptyMissing = emptyMissing
    self.alwaysMissing = alwaysMissing
    self.processingForever = processingForever
    self.partDelay = partDelay
  }

  func callUploadRPC(
    method: InlineProtocol.Method,
    input: RpcCall.OneOf_Input?,
    timeout _: Duration?
  ) async throws -> RpcResult.OneOf_Result? {
    methods.append(method)
    switch (method, input) {
    case let (.createUpload, .createUpload(create)):
      createAttempts += 1
      createUploadIDs.append(create.clientUploadID)
      #expect(create.byteCount == 3)
      #expect(create.sha256.count == 32)
      if createAttempts <= createResponsesLost {
        throw SimulatedUploadFailure.responseLost
      }
      var result = CreateUploadResult()
      result.uploadID = Data(repeating: 7, count: 16)
      result.partSize = partSize
      result.partCount = partCount
      return .createUpload(result)
    case let (.saveUploadPart, .saveUploadPart(save)):
      if partDelay > .zero { try await Task.sleep(for: partDelay) }
      #expect(save.partIndex == 0)
      #expect(save.data == Data([1, 2, 3]))
      saveAttempts += 1
      if partFailureMode == .beforeAcceptanceOnce, saveAttempts == 1 {
        throw SimulatedUploadFailure.responseLost
      }
      accepted = true
      if partFailureMode == .afterAcceptance {
        throw SimulatedUploadFailure.responseLost
      }
      return .saveUploadPart(SaveUploadPartResult())
    case (.getUploadState, .getUploadState):
      var state = GetUploadStateResult()
      state.status = .uploading
      state.acceptedParts = accepted ? [0] : []
      return .getUploadState(state)
    case (.finishUpload, .finishUpload):
      if processingForever {
        var processing = UploadProcessing()
        processing.retryAfterSeconds = 30
        var finish = FinishUploadResult()
        finish.processing = processing
        return .finishUpload(finish)
      }
      if emptyMissing {
        var finish = FinishUploadResult()
        finish.missing = UploadMissingParts()
        return .finishUpload(finish)
      }
      if alwaysMissing {
        var missing = UploadMissingParts()
        missing.partIndices = [0]
        var finish = FinishUploadResult()
        finish.missing = missing
        return .finishUpload(finish)
      }
      if let finishFailure {
        var finish = FinishUploadResult()
        finish.failed = finishFailure
        return .finishUpload(finish)
      }
      var photo = Photo()
      photo.id = 77
      var complete = UploadComplete()
      complete.fileUniqueID = "INP_native"
      complete.photo = photo
      var finish = FinishUploadResult()
      finish.complete = complete
      return .finishUpload(finish)
    case (.cancelUpload, .cancelUpload):
      var result = CancelUploadResult()
      result.canceled = true
      return .cancelUpload(result)
    default:
      Issue.record("Unexpected upload RPC \(method)")
      return nil
    }
  }

  func calledMethods() -> [InlineProtocol.Method] { methods }
  func createdUploadIDs() -> [Data] { createUploadIDs }
}

private actor FinishResponseLostUploadRPCMock: NativeUploadRPCTransport {
  enum ReconciliationMode {
    case complete
    case uploading
    case processingThenComplete
  }

  private let reconciliationMode: ReconciliationMode
  private(set) var methods: [InlineProtocol.Method] = []
  private var finishCommitted = false
  private var finishAttempts = 0

  init(reconciliationMode: ReconciliationMode = .complete) {
    self.reconciliationMode = reconciliationMode
  }

  func callUploadRPC(
    method: InlineProtocol.Method,
    input: RpcCall.OneOf_Input?,
    timeout _: Duration?
  ) async throws -> RpcResult.OneOf_Result? {
    methods.append(method)
    switch (method, input) {
    case let (.createUpload, .createUpload(create)):
      var result = CreateUploadResult()
      result.uploadID = create.clientUploadID
      result.partSize = 524_288
      result.partCount = 1
      return .createUpload(result)
    case let (.saveUploadPart, .saveUploadPart(save)):
      #expect(save.partIndex == 0)
      #expect(save.data == Data([1, 2, 3]))
      return .saveUploadPart(SaveUploadPartResult())
    case (.finishUpload, .finishUpload):
      finishAttempts += 1
      if reconciliationMode == .processingThenComplete, finishAttempts > 1 {
        var photo = Photo()
        photo.id = 79
        var complete = UploadComplete()
        complete.fileUniqueID = "INP_finish_replayed"
        complete.photo = photo
        var finish = FinishUploadResult()
        finish.complete = complete
        return .finishUpload(finish)
      }
      finishCommitted = true
      throw SimulatedUploadFailure.responseLost
    case (.getUploadState, .getUploadState):
      #expect(finishCommitted)
      if reconciliationMode == .uploading {
        var state = GetUploadStateResult()
        state.status = .uploading
        state.acceptedParts = [0]
        return .getUploadState(state)
      }
      if reconciliationMode == .processingThenComplete {
        var state = GetUploadStateResult()
        state.status = .processing
        state.acceptedParts = [0]
        return .getUploadState(state)
      }
      var photo = Photo()
      photo.id = 78
      var complete = UploadComplete()
      complete.fileUniqueID = "INP_finish_reconciled"
      complete.photo = photo
      var state = GetUploadStateResult()
      state.status = .complete
      state.acceptedParts = [0]
      state.complete = complete
      return .getUploadState(state)
    default:
      Issue.record("Unexpected upload RPC \(method)")
      return nil
    }
  }

  func calledMethods() -> [InlineProtocol.Method] { methods }
}

/// A server that stores a small file sent inline with create and completes it in the same reply.
private actor InlineCreateRPCMock: NativeUploadRPCTransport {
  private(set) var methods: [InlineProtocol.Method] = []
  private(set) var inlineData: Data?

  func callUploadRPC(
    method: InlineProtocol.Method,
    input: RpcCall.OneOf_Input?,
    timeout _: Duration?
  ) async throws -> RpcResult.OneOf_Result? {
    methods.append(method)
    guard case let (.createUpload, .createUpload(create)) = (method, input) else {
      Issue.record("Unexpected upload RPC \(method)")
      return nil
    }
    inlineData = create.hasInlineData ? create.inlineData : nil
    var complete = UploadComplete()
    complete.fileUniqueID = "IND_inline"
    var result = CreateUploadResult()
    result.uploadID = Data(repeating: 9, count: 16)
    result.partSize = 524_288
    result.partCount = 1
    result.acceptedParts = [0]
    result.complete = complete
    return .createUpload(result)
  }
}

private actor PassthroughUploadStaging: NativeUploadStaging {
  private var discarded = false
  func stage(logicalID _: String, sourceURL: URL) -> URL { sourceURL }
  func discard(logicalID _: String) { discarded = true }
  func wasDiscarded() -> Bool { discarded }
}

private actor AdmissionProbeUploadStaging: NativeUploadStaging {
  private(set) var admitted = false
  func stage(logicalID _: String, sourceURL _: URL) throws -> URL {
    admitted = true
    throw SimulatedUploadFailure.responseLost
  }
  func discard(logicalID _: String) {}
}

private actor CancelingUploadStaging: NativeUploadStaging {
  private var discarded = false

  func stage(logicalID _: String, sourceURL: URL) -> URL {
    withUnsafeCurrentTask { $0?.cancel() }
    return sourceURL
  }

  func discard(logicalID _: String) { discarded = true }
  func wasDiscarded() -> Bool { discarded }
}

private actor BlockingPartUploadRPCMock: NativeUploadRPCTransport {
  private var createdUploads = 0
  private var inlineCreates: [Bool] = []
  private var startedParts: [UInt8] = []
  private var partContinuations: [CheckedContinuation<Void, Never>] = []
  private var finishedUploads = 0
  private var cancelledUploads = 0

  func callUploadRPC(
    method: InlineProtocol.Method,
    input: RpcCall.OneOf_Input?,
    timeout _: Duration?
  ) async throws -> RpcResult.OneOf_Result? {
    switch (method, input) {
    case let (.createUpload, .createUpload(create)):
      createdUploads += 1
      inlineCreates.append(create.hasInlineData)
      var result = CreateUploadResult()
      result.uploadID = create.clientUploadID
      result.partSize = 524_288
      result.partCount = 1
      return .createUpload(result)
    case let (.saveUploadPart, .saveUploadPart(save)):
      startedParts.append(try #require(save.data.first))
      await withCheckedContinuation { continuation in
        partContinuations.append(continuation)
      }
      var result = SaveUploadPartResult()
      result.alreadyPresent = false
      return .saveUploadPart(result)
    case (.finishUpload, .finishUpload):
      finishedUploads += 1
      var photo = Photo()
      photo.id = 88
      var complete = UploadComplete()
      complete.fileUniqueID = "INP_slot"
      complete.photo = photo
      var finish = FinishUploadResult()
      finish.complete = complete
      return .finishUpload(finish)
    case (.cancelUpload, .cancelUpload):
      cancelledUploads += 1
      return .cancelUpload(CancelUploadResult())
    default:
      Issue.record("Unexpected upload RPC \(method)")
      return nil
    }
  }

  func createCount() -> Int { createdUploads }
  func inlineCreateFlags() -> [Bool] { inlineCreates }
  func startedValues() -> [UInt8] { startedParts }
  func finishCount() -> Int { finishedUploads }
  func cancelCount() -> Int { cancelledUploads }

  func releaseAllParts() {
    let continuations = partContinuations
    partContinuations.removeAll()
    for continuation in continuations {
      continuation.resume()
    }
  }
}

/// Saves parts after a short random delay and tracks how many run at once, for the part-window
/// stress test.
private actor StressPartUploadRPCMock: NativeUploadRPCTransport {
  static let partSize = 524_288
  static let partCount = 3
  private var inFlight = 0
  private(set) var maxInFlight = 0
  private(set) var finishedUploads = 0

  func callUploadRPC(
    method: InlineProtocol.Method,
    input: RpcCall.OneOf_Input?,
    timeout _: Duration?
  ) async throws -> RpcResult.OneOf_Result? {
    switch (method, input) {
    case let (.createUpload, .createUpload(create)):
      var result = CreateUploadResult()
      result.uploadID = create.clientUploadID
      result.partSize = UInt32(Self.partSize)
      result.partCount = UInt32(Self.partCount)
      return .createUpload(result)
    case (.saveUploadPart, .saveUploadPart):
      inFlight += 1
      maxInFlight = max(maxInFlight, inFlight)
      defer { inFlight -= 1 }
      try await Task.sleep(for: .microseconds(Int.random(in: 0 ... 3_000)))
      return .saveUploadPart(SaveUploadPartResult())
    case (.finishUpload, .finishUpload):
      finishedUploads += 1
      var complete = UploadComplete()
      complete.fileUniqueID = "INP_stress"
      var finish = FinishUploadResult()
      finish.complete = complete
      return .finishUpload(finish)
    case (.cancelUpload, .cancelUpload):
      return .cancelUpload(CancelUploadResult())
    default:
      Issue.record("Unexpected upload RPC \(method)")
      return nil
    }
  }
}

private actor CompletionProbe {
  private var completed = false
  func markCompleted() { completed = true }
  func isCompleted() -> Bool { completed }
}

private actor PipelinedPartUploadRPCMock: NativeUploadRPCTransport {
  private var startedParts: [UInt32] = []
  private var completedParts: Set<UInt32> = []
  private var partContinuations: [UInt32: CheckedContinuation<Void, Never>] = [:]
  private var finishCalls = 0

  func callUploadRPC(
    method: InlineProtocol.Method,
    input: RpcCall.OneOf_Input?,
    timeout _: Duration?
  ) async throws -> RpcResult.OneOf_Result? {
    switch (method, input) {
    case let (.createUpload, .createUpload(create)):
      #expect(create.byteCount == 6 * 524_288)
      var result = CreateUploadResult()
      result.uploadID = create.clientUploadID
      result.partSize = 524_288
      result.partCount = 6
      return .createUpload(result)
    case let (.saveUploadPart, .saveUploadPart(save)):
      startedParts.append(save.partIndex)
      await withCheckedContinuation { continuation in
        partContinuations[save.partIndex] = continuation
      }
      completedParts.insert(save.partIndex)
      return .saveUploadPart(SaveUploadPartResult())
    case (.finishUpload, .finishUpload):
      finishCalls += 1
      #expect(completedParts == Set(0 ..< 6))
      var complete = UploadComplete()
      complete.fileUniqueID = "INP_pipeline"
      var finish = FinishUploadResult()
      finish.complete = complete
      return .finishUpload(finish)
    default:
      Issue.record("Unexpected upload RPC \(method)")
      return nil
    }
  }

  func started() -> [UInt32] { startedParts }
  func finishCount() -> Int { finishCalls }

  func release(_ partIndex: UInt32) {
    partContinuations.removeValue(forKey: partIndex)?.resume()
  }
}

private final class UploadProgressRecorder: @unchecked Sendable {
  private let lock = NSLock()
  private var values: [Int64] = []

  func append(_ value: Int64) {
    lock.withLock { values.append(value) }
  }

  func recordedValues() -> [Int64] {
    lock.withLock { values }
  }
}

private enum UploadAccountFenceError: Error { case changed }

private final class TestUploadAccountFence: NativeUploadAccountFencing, @unchecked Sendable {
  private let lock = NSLock()
  private var current = AuthAccountMutationToken(generation: 1, userID: 7)

  func beginUploadAccountFence() throws -> AuthAccountMutationToken { lock.withLock { current } }
  func validateUploadAccountFence(_ token: AuthAccountMutationToken) throws {
    if lock.withLock({ token != current }) { throw UploadAccountFenceError.changed }
  }
  func switchAccount() {
    lock.withLock {
      current = AuthAccountMutationToken(generation: current.generation + 1, userID: 8)
    }
  }
}

private actor BlockingUploadStaging: NativeUploadStaging {
  let entered = AsyncStream<Void>.makeStream()
  let release = AsyncStream<Void>.makeStream()
  private var discarded = false

  func stage(logicalID _: String, sourceURL: URL) async -> URL {
    entered.continuation.yield()
    for await _ in release.stream { break }
    return sourceURL
  }
  func discard(logicalID _: String) { discarded = true }
  func wasDiscarded() -> Bool { discarded }
}

private actor AccountFencedUploadRPCMock: AccountBoundNativeUploadRPCTransport {
  let fence: TestUploadAccountFence
  private var methods: [InlineProtocol.Method] = []

  init(fence: TestUploadAccountFence) { self.fence = fence }

  func callUploadRPC(
    method _: InlineProtocol.Method,
    input _: RpcCall.OneOf_Input?,
    timeout _: Duration?
  ) async throws -> RpcResult.OneOf_Result? {
    Issue.record("Account-fenced upload used the unfenced RPC overload")
    throw UploadAccountFenceError.changed
  }

  func callUploadRPC(
    method: InlineProtocol.Method,
    input: RpcCall.OneOf_Input?,
    timeout _: Duration?,
    accountToken: AuthAccountMutationToken
  ) async throws -> RpcResult.OneOf_Result? {
    try fence.validateUploadAccountFence(accountToken)
    methods.append(method)
    switch (method, input) {
    case let (.createUpload, .createUpload(create)):
      var result = CreateUploadResult()
      result.uploadID = create.clientUploadID
      result.partSize = 524_288
      result.partCount = UInt32((create.byteCount + 524_287) / 524_288)
      return .createUpload(result)
    case (.saveUploadPart, .saveUploadPart):
      fence.switchAccount()
      return .saveUploadPart(SaveUploadPartResult())
    case (.cancelUpload, .cancelUpload):
      return .cancelUpload(CancelUploadResult())
    default:
      Issue.record("Unexpected account-fenced RPC \(method)")
      return nil
    }
  }

  func calledMethods() -> [InlineProtocol.Method] { methods }
}

@Suite("Native upload")
struct NativeUploadTests {
  @Test("rejects an over-limit file before staging")
  func rejectsOverLimitBeforeStaging() async throws {
    let source = FileManager.default.temporaryDirectory
      .appendingPathComponent("inline-native-upload-limit-\(UUID().uuidString)")
    FileManager.default.createFile(atPath: source.path, contents: Data())
    let handle = try FileHandle(forWritingTo: source)
    try handle.truncate(atOffset: 20_000_001)
    try handle.close()
    defer { try? FileManager.default.removeItem(at: source) }
    let transport = UploadRPCMock()
    let staging = PassthroughUploadStaging()
    let coordinator = DurableUploadCoordinator(
      transport: transport, staging: staging, ownerScope: { "test-owner" }
    )
    await #expect(throws: NativeMediaUploadError.self) {
      try await coordinator.upload(NativeMediaUploadRequest(
        logicalID: "voice:large", fileURL: source, fileName: "large.ogg",
        mimeType: "audio/ogg", kind: .voice
      ), progress: { _, _ in })
    }
    #expect(await transport.calledMethods().isEmpty)
    #expect(!(await staging.wasDiscarded()))
  }

  @Test("document and video admission include 500 MB and reject the next byte", arguments: [297_000_000, 500_000_000, 500_000_001], [UploadKind.document, .video])
  func documentSizeBoundary(byteCount: Int, kind: UploadKind) async throws {
    let source = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    FileManager.default.createFile(atPath: source.path, contents: Data())
    let handle = try FileHandle(forWritingTo: source)
    try handle.truncate(atOffset: UInt64(byteCount))
    try handle.close()
    defer { try? FileManager.default.removeItem(at: source) }
    let staging = AdmissionProbeUploadStaging()
    let transport = UploadRPCMock()
    let coordinator = DurableUploadCoordinator(transport: transport, staging: staging, ownerScope: { "test-owner" })
    do {
      _ = try await coordinator.upload(NativeMediaUploadRequest(
        logicalID: "document:boundary", fileURL: source, fileName: "boundary.zip",
        mimeType: "application/zip", kind: kind
      ), progress: { _, _ in })
      Issue.record("Expected the admission probe or size rejection")
    } catch is SimulatedUploadFailure {
      #expect(byteCount <= 500_000_000)
    } catch NativeMediaUploadError.fileTooLarge {
      #expect(byteCount > 500_000_000)
    }
    #expect(await staging.admitted == (byteCount <= 500_000_000))
    #expect(await transport.calledMethods().isEmpty)
  }

  @Test("account switch while staging is blocked performs no replacement-account RPC")
  func accountSwitchDuringStaging() async throws {
    let source = FileManager.default.temporaryDirectory
      .appendingPathComponent("inline-native-upload-account-stage-\(UUID().uuidString)")
    try Data([1, 2, 3]).write(to: source)
    defer { try? FileManager.default.removeItem(at: source) }
    let fence = TestUploadAccountFence()
    let transport = AccountFencedUploadRPCMock(fence: fence)
    let staging = BlockingUploadStaging()
    let coordinator = DurableUploadCoordinator(
      transport: transport, staging: staging, accountFence: fence, ownerScope: { "test-owner" }
    )
    let upload = Task {
      try await coordinator.upload(NativeMediaUploadRequest(
        logicalID: "document:account-stage", fileURL: source, fileName: "proof.bin",
        mimeType: "application/octet-stream", kind: .document
      ), progress: { _, _ in })
    }
    for await _ in await staging.entered.stream { break }
    fence.switchAccount()
    await staging.release.continuation.finish()
    await #expect(throws: UploadAccountFenceError.self) { try await upload.value }
    #expect(await transport.calledMethods().isEmpty)
    #expect(await staging.wasDiscarded())
  }

  @Test("account switch between parts stops RPCs, cleans staging, and emits no late progress")
  func accountSwitchBetweenParts() async throws {
    let source = FileManager.default.temporaryDirectory
      .appendingPathComponent("inline-native-upload-account-parts-\(UUID().uuidString)")
    try Data(repeating: 1, count: 2 * 524_288).write(to: source)
    defer { try? FileManager.default.removeItem(at: source) }
    let fence = TestUploadAccountFence()
    let transport = AccountFencedUploadRPCMock(fence: fence)
    let staging = PassthroughUploadStaging()
    let progress = UploadProgressRecorder()
    let coordinator = DurableUploadCoordinator(
      transport: transport, staging: staging, accountFence: fence, ownerScope: { "test-owner" }
    )
    await #expect(throws: UploadAccountFenceError.self) {
      try await coordinator.upload(NativeMediaUploadRequest(
        logicalID: "document:account-parts", fileURL: source, fileName: "proof.bin",
        mimeType: "application/octet-stream", kind: .document
      ), progress: { accepted, _ in progress.append(accepted) })
    }
    #expect(await transport.calledMethods() == [.createUpload, .saveUploadPart])
    #expect(progress.recordedValues() == [0])
    #expect(await staging.wasDiscarded())
  }

  @Test("a single-part file goes inline with create and completes in one call")
  func inlineCreateCompletes() async throws {
    let source = FileManager.default.temporaryDirectory
      .appendingPathComponent("inline-native-upload-inline-\(UUID().uuidString)")
    try Data([1, 2, 3]).write(to: source)
    defer { try? FileManager.default.removeItem(at: source) }
    let transport = InlineCreateRPCMock()
    let staging = PassthroughUploadStaging()
    let coordinator = DurableUploadCoordinator(transport: transport, staging: staging, ownerScope: { "test-owner" })
    let progress = UploadProgressRecorder()
    let complete = try await coordinator.upload(NativeMediaUploadRequest(
      logicalID: "document:inline", fileURL: source, fileName: "a.bin", mimeType: "application/octet-stream",
      kind: .document
    ), progress: { sent, _ in progress.append(sent) })
    #expect(complete.fileUniqueID == "IND_inline")
    #expect(await transport.methods == [.createUpload])
    #expect(await transport.inlineData == Data([1, 2, 3]))
    #expect(progress.recordedValues().last == 3)
    #expect(await staging.wasDiscarded())
  }

  @Test("stops re-sending parts a server keeps reporting missing")
  func missingPartRoundsAreBounded() async throws {
    let source = FileManager.default.temporaryDirectory
      .appendingPathComponent("inline-native-upload-always-missing-\(UUID().uuidString)")
    try Data([1, 2, 3]).write(to: source)
    defer { try? FileManager.default.removeItem(at: source) }
    let transport = UploadRPCMock(partFailureMode: .beforeAcceptanceOnce, alwaysMissing: true)
    let coordinator = DurableUploadCoordinator(
      transport: transport, staging: PassthroughUploadStaging(), ownerScope: { "test-owner" }
    )
    await #expect(throws: NativeMediaUploadError.self) {
      try await coordinator.upload(NativeMediaUploadRequest(
        logicalID: "photo:always-missing", fileURL: source, fileName: "photo.jpg", mimeType: "image/jpeg", kind: .photo
      ), progress: { _, _ in })
    }
    let finishes = await transport.calledMethods().filter { $0 == .finishUpload }.count
    #expect(finishes == DurableUploadCoordinator.maximumMissingPartRounds + 1)
  }

  @Test("rejects empty missing-parts result instead of looping finish")
  func emptyMissingPartsIsTerminal() async throws {
    let source = FileManager.default.temporaryDirectory
      .appendingPathComponent("inline-native-upload-empty-missing-\(UUID().uuidString)")
    try Data([1, 2, 3]).write(to: source)
    defer { try? FileManager.default.removeItem(at: source) }
    let transport = UploadRPCMock(emptyMissing: true)
    let staging = PassthroughUploadStaging()
    let coordinator = DurableUploadCoordinator(transport: transport, staging: staging, ownerScope: { "test-owner" })
    await #expect(throws: NativeMediaUploadError.self) {
      try await coordinator.upload(NativeMediaUploadRequest(
        logicalID: "photo:empty-missing", fileURL: source, fileName: "photo.jpg", mimeType: "image/jpeg", kind: .photo
      ), progress: { _, _ in })
    }
    #expect(await transport.calledMethods().filter { $0 == .finishUpload }.count == 1)
    #expect(await transport.calledMethods().last == .cancelUpload)
    #expect(await staging.wasDiscarded())
  }

  @Test("discards staging when local hashing fails before create")
  func failedHashDiscardsStaging() async {
    let missing = FileManager.default.temporaryDirectory
      .appendingPathComponent("inline-native-upload-missing-\(UUID().uuidString)")
    let transport = UploadRPCMock()
    let staging = PassthroughUploadStaging()
    let coordinator = DurableUploadCoordinator(transport: transport, staging: staging, ownerScope: { "test-owner" })
    do {
      _ = try await coordinator.upload(NativeMediaUploadRequest(
        logicalID: "photo:missing", fileURL: missing, fileName: "photo.jpg", mimeType: "image/jpeg", kind: .photo
      ), progress: { _, _ in })
      Issue.record("Missing staged body was accepted")
    } catch {
      #expect(await staging.wasDiscarded())
      #expect(await transport.calledMethods().isEmpty)
    }
  }

  @Test(
    "rejects invalid geometry before arithmetic or transfer",
    arguments: [UInt32(0), UInt32(1), UInt32(16 * 1_048_576), UInt32.max]
  )
  func rejectsInvalidPartSize(partSize: UInt32) async throws {
    let source = FileManager.default.temporaryDirectory
      .appendingPathComponent("inline-native-upload-geometry-\(UUID().uuidString)")
    try Data([1, 2, 3]).write(to: source)
    defer { try? FileManager.default.removeItem(at: source) }
    let transport = UploadRPCMock(partSize: partSize)
    let staging = PassthroughUploadStaging()
    let coordinator = DurableUploadCoordinator(
      transport: transport,
      staging: staging,
      ownerScope: { "test-owner" }
    )
    await #expect(throws: NativeMediaUploadError.self) {
      try await coordinator.upload(NativeMediaUploadRequest(
        logicalID: "photo:geometry", fileURL: source, fileName: "photo.jpg", mimeType: "image/jpeg", kind: .photo
      ), progress: { _, _ in })
    }
    #expect(await transport.calledMethods() == [.createUpload, .cancelUpload])
    #expect(await staging.wasDiscarded())
  }

  @Test("rejects more than one thousand parts before transfer")
  func rejectsExcessivePartCount() async throws {
    let source = FileManager.default.temporaryDirectory
      .appendingPathComponent("inline-native-upload-part-count-\(UUID().uuidString)")
    try Data([1, 2, 3]).write(to: source)
    defer { try? FileManager.default.removeItem(at: source) }
    let transport = UploadRPCMock(partCount: 1_001)
    let staging = PassthroughUploadStaging()
    let coordinator = DurableUploadCoordinator(
      transport: transport,
      staging: staging,
      ownerScope: { "test-owner" }
    )
    await #expect(throws: NativeMediaUploadError.self) {
      try await coordinator.upload(NativeMediaUploadRequest(
        logicalID: "photo:part-count",
        fileURL: source,
        fileName: "photo.jpg",
        mimeType: "image/jpeg",
        kind: .photo
      ), progress: { _, _ in })
    }
    #expect(await transport.calledMethods() == [.createUpload, .cancelUpload])
    #expect(await staging.wasDiscarded())
  }

  @Test("discards terminal rejection staging but preserves retryable failures", arguments: [false, true])
  func rejectedUploadCleanup(retryable: Bool) async throws {
    let source = FileManager.default.temporaryDirectory
      .appendingPathComponent("inline-native-upload-rejection-\(UUID().uuidString)")
    try Data([1, 2, 3]).write(to: source)
    defer { try? FileManager.default.removeItem(at: source) }
    var failure = UploadFailure()
    failure.code = .uploadFailureInvalidMedia
    failure.retryable = retryable
    let transport = UploadRPCMock(finishFailure: failure)
    let staging = PassthroughUploadStaging()
    let coordinator = DurableUploadCoordinator(transport: transport, staging: staging, ownerScope: { "test-owner" })
    await #expect(throws: NativeMediaUploadError.self) {
      try await coordinator.upload(NativeMediaUploadRequest(
        logicalID: "photo:rejection", fileURL: source, fileName: "photo.jpg", mimeType: "image/jpeg", kind: .photo
      ), progress: { _, _ in })
    }
    #expect(await staging.wasDiscarded() == !retryable)
    #expect(await transport.calledMethods().contains(.cancelUpload) == !retryable)
  }

  @Test("bounds authenticated processing retry hints")
  func boundsProcessingRetryHints() {
    #expect(boundedUploadProcessingRetrySeconds(0) == 1)
    #expect(boundedUploadProcessingRetrySeconds(2) == 2)
    #expect(boundedUploadProcessingRetrySeconds(UInt32.max) == 30)
  }

  @Test("successful processing replies cannot leave a send pending indefinitely")
  func processingHasSeparateDeadline() async throws {
    let source = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    try Data([1, 2, 3]).write(to: source)
    defer { try? FileManager.default.removeItem(at: source) }
    let transport = UploadRPCMock(processingForever: true)
    let staging = PassthroughUploadStaging()
    let coordinator = DurableUploadCoordinator(
      transport: transport, staging: staging, processingTimeout: .milliseconds(20),
      ownerScope: { "test-owner" }
    )
    do {
      _ = try await coordinator.upload(NativeMediaUploadRequest(
        logicalID: "photo:processing-timeout", fileURL: source, fileName: "photo.jpg",
        mimeType: "image/jpeg", kind: .photo
      ), progress: { _, _ in })
      Issue.record("Expected a processing timeout")
    } catch NativeMediaUploadError.processingTimedOut {}
    // Preserve the durable owner so a manual retry can reconcile late success.
    #expect(!(await staging.wasDiscarded()))
    #expect(!(await transport.calledMethods().contains(.cancelUpload)))
    #expect(await transport.calledMethods().contains(.finishUpload))
    let previousID = try #require(await transport.createdUploadIDs().first)
    do {
      _ = try await coordinator.upload(NativeMediaUploadRequest(
        logicalID: "photo:processing-timeout", fileURL: source, fileName: "photo.jpg",
        mimeType: "image/jpeg", kind: .photo
      ), progress: { _, _ in })
      Issue.record("Expected another processing timeout")
    } catch NativeMediaUploadError.processingTimedOut {}
    #expect(await transport.createdUploadIDs() == [previousID, previousID])
  }

  @Test("the processing deadline starts after healthy part transfers finish")
  func processingDeadlineDoesNotLimitTransfers() async throws {
    let source = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    try Data([1, 2, 3]).write(to: source)
    defer { try? FileManager.default.removeItem(at: source) }
    let transport = UploadRPCMock(partDelay: .milliseconds(80))
    let coordinator = DurableUploadCoordinator(
      transport: transport, staging: PassthroughUploadStaging(), processingTimeout: .milliseconds(20),
      ownerScope: { "test-owner" }
    )
    let result = try await coordinator.upload(NativeMediaUploadRequest(
      logicalID: "photo:healthy-slow-transfer", fileURL: source, fileName: "photo.jpg",
      mimeType: "image/jpeg", kind: .photo
    ), progress: { _, _ in })
    #expect(result.fileUniqueID == "INP_native")
  }

  @Test("canceling processing exits promptly and releases local staging")
  func processingRemainsCancelable() async throws {
    let source = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    try Data([1, 2, 3]).write(to: source)
    defer { try? FileManager.default.removeItem(at: source) }
    let transport = UploadRPCMock(processingForever: true)
    let staging = PassthroughUploadStaging()
    let coordinator = DurableUploadCoordinator(transport: transport, staging: staging, ownerScope: { "test-owner" })
    let upload = Task {
      try await coordinator.upload(NativeMediaUploadRequest(
        logicalID: "photo:processing-cancel", fileURL: source, fileName: "photo.jpg",
        mimeType: "image/jpeg", kind: .photo
      ), progress: { _, _ in })
    }
    defer { upload.cancel() }
    let deadline = ContinuousClock.now.advanced(by: .seconds(2))
    while !(await transport.calledMethods().contains(.finishUpload)) {
      if ContinuousClock.now >= deadline {
        Issue.record("Upload did not reach processing")
        return
      }
      try await Task.sleep(for: .milliseconds(1))
    }
    upload.cancel()
    await #expect(throws: CancellationError.self) { try await upload.value }
    #expect(await staging.wasDiscarded())
    #expect(await transport.calledMethods().contains(.cancelUpload))
  }

  @Test("reconciles a response lost after the server accepts a part")
  func reconcilesLostSaveResponse() async throws {
    let source = FileManager.default.temporaryDirectory
      .appendingPathComponent("inline-native-upload-test-\(UUID().uuidString)")
    try Data([1, 2, 3]).write(to: source)
    defer { try? FileManager.default.removeItem(at: source) }

    let transport = UploadRPCMock()
    let coordinator = DurableUploadCoordinator(
      transport: transport,
      ownerScope: { "test-owner" }
    )
    let complete = try await coordinator.upload(
      NativeMediaUploadRequest(
        logicalID: "photo:-1",
        fileURL: source,
        fileName: "photo.jpg",
        mimeType: "image/jpeg",
        kind: .photo
      ),
      progress: { _, _ in }
    )

    #expect(complete.fileUniqueID == "INP_native")
    #expect(complete.photo.id == 77)
    #expect(await transport.calledMethods() == [
      .createUpload,
      .saveUploadPart,
      .getUploadState,
      .finishUpload,
    ])
  }

  @Test("replays create once with the same stable client upload ID after a lost response")
  func replaysLostCreateResponse() async throws {
    let source = FileManager.default.temporaryDirectory
      .appendingPathComponent("inline-native-upload-create-replay-\(UUID().uuidString)")
    try Data([1, 2, 3]).write(to: source)
    defer { try? FileManager.default.removeItem(at: source) }
    let transport = UploadRPCMock(createResponsesLost: 1)
    let staging = PassthroughUploadStaging()
    let coordinator = DurableUploadCoordinator(
      transport: transport,
      staging: staging,
      ownerScope: { "test-owner" }
    )

    let complete = try await coordinator.upload(NativeMediaUploadRequest(
      logicalID: "photo:create-replay",
      fileURL: source,
      fileName: "photo.jpg",
      mimeType: "image/jpeg",
      kind: .photo
    ), progress: { _, _ in })

    #expect(complete.fileUniqueID == "INP_native")
    let clientUploadIDs = await transport.createdUploadIDs()
    #expect(clientUploadIDs.count == 2)
    #expect(clientUploadIDs[0] == clientUploadIDs[1])
    let methods = await transport.calledMethods()
    #expect(Array(methods.prefix(2)) == [.createUpload, .createUpload])
    #expect(await staging.wasDiscarded())
  }

  @Test("preserves staging when both bounded create responses are lost")
  func preservesStagingAfterAmbiguousCreate() async throws {
    let source = FileManager.default.temporaryDirectory
      .appendingPathComponent("inline-native-upload-create-ambiguous-\(UUID().uuidString)")
    try Data([1, 2, 3]).write(to: source)
    defer { try? FileManager.default.removeItem(at: source) }
    let transport = UploadRPCMock(createResponsesLost: 2)
    let staging = PassthroughUploadStaging()
    let coordinator = DurableUploadCoordinator(
      transport: transport,
      staging: staging,
      ownerScope: { "test-owner" }
    )

    await #expect(throws: SimulatedUploadFailure.self) {
      try await coordinator.upload(NativeMediaUploadRequest(
        logicalID: "photo:create-ambiguous",
        fileURL: source,
        fileName: "photo.jpg",
        mimeType: "image/jpeg",
        kind: .photo
      ), progress: { _, _ in })
    }

    #expect(await transport.calledMethods() == [.createUpload, .createUpload])
    let clientUploadIDs = await transport.createdUploadIDs()
    #expect(clientUploadIDs.count == 2)
    #expect(clientUploadIDs[0] == clientUploadIDs[1])
    #expect(!(await staging.wasDiscarded()))
  }

  @Test("replays a part once when authoritative state says it is missing")
  func replaysMissingPartOnce() async throws {
    let source = FileManager.default.temporaryDirectory
      .appendingPathComponent("inline-native-upload-replay-test-\(UUID().uuidString)")
    try Data([1, 2, 3]).write(to: source)
    defer { try? FileManager.default.removeItem(at: source) }

    let transport = UploadRPCMock(partFailureMode: .beforeAcceptanceOnce)
    let coordinator = DurableUploadCoordinator(
      transport: transport,
      staging: PassthroughUploadStaging(),
      ownerScope: { "test-owner" }
    )
    let complete = try await coordinator.upload(
      NativeMediaUploadRequest(
        logicalID: "photo:replay",
        fileURL: source,
        fileName: "photo.jpg",
        mimeType: "image/jpeg",
        kind: .photo
      ),
      progress: { _, _ in }
    )

    #expect(complete.fileUniqueID == "INP_native")
    #expect(await transport.calledMethods() == [
      .createUpload,
      .saveUploadPart,
      .getUploadState,
      .saveUploadPart,
      .finishUpload,
    ])
  }

  @Test("reconciles a finish response lost after finalization commits")
  func reconcilesLostFinishResponse() async throws {
    let source = FileManager.default.temporaryDirectory
      .appendingPathComponent("inline-native-upload-finish-test-\(UUID().uuidString)")
    try Data([1, 2, 3]).write(to: source)
    defer { try? FileManager.default.removeItem(at: source) }

    let transport = FinishResponseLostUploadRPCMock()
    let coordinator = DurableUploadCoordinator(
      transport: transport,
      staging: PassthroughUploadStaging(),
      ownerScope: { "test-owner" }
    )
    let complete = try await coordinator.upload(
      NativeMediaUploadRequest(
        logicalID: "photo:finish-lost",
        fileURL: source,
        fileName: "photo.jpg",
        mimeType: "image/jpeg",
        kind: .photo
      ),
      progress: { _, _ in }
    )

    #expect(complete.fileUniqueID == "INP_finish_reconciled")
    #expect(complete.photo.id == 78)
    #expect(await transport.calledMethods() == [
      .createUpload,
      .saveUploadPart,
      .finishUpload,
      .getUploadState,
    ])
  }

  @Test("replays finish after a lost response reports processing")
  func replaysFinishAfterProcessingProbe() async throws {
    let source = FileManager.default.temporaryDirectory
      .appendingPathComponent("inline-native-upload-processing-replay-test-\(UUID().uuidString)")
    try Data([1, 2, 3]).write(to: source)
    defer { try? FileManager.default.removeItem(at: source) }

    let transport = FinishResponseLostUploadRPCMock(reconciliationMode: .processingThenComplete)
    let coordinator = DurableUploadCoordinator(
      transport: transport,
      staging: PassthroughUploadStaging(),
      ownerScope: { "test-owner" }
    )
    let complete = try await coordinator.upload(
      NativeMediaUploadRequest(
        logicalID: "photo:processing-replay",
        fileURL: source,
        fileName: "photo.jpg",
        mimeType: "image/jpeg",
        kind: .photo
      ),
      progress: { _, _ in }
    )

    #expect(complete.fileUniqueID == "INP_finish_replayed")
    #expect(complete.photo.id == 79)
    #expect(await transport.calledMethods() == [
      .createUpload,
      .saveUploadPart,
      .finishUpload,
      .getUploadState,
      .finishUpload,
    ])
  }

  @Test("bounds ambiguous finish retries without new accepted parts")
  func boundsAmbiguousFinishRetries() async throws {
    let source = FileManager.default.temporaryDirectory
      .appendingPathComponent("inline-native-upload-finish-bound-test-\(UUID().uuidString)")
    try Data([1, 2, 3]).write(to: source)
    defer { try? FileManager.default.removeItem(at: source) }

    let transport = FinishResponseLostUploadRPCMock(reconciliationMode: .uploading)
    let coordinator = DurableUploadCoordinator(
      transport: transport,
      staging: PassthroughUploadStaging(),
      ownerScope: { "test-owner" }
    )
    await #expect(throws: SimulatedUploadFailure.self) {
      try await coordinator.upload(
        NativeMediaUploadRequest(
          logicalID: "photo:finish-bound",
          fileURL: source,
          fileName: "photo.jpg",
          mimeType: "image/jpeg",
          kind: .photo
        ),
        progress: { _, _ in }
      )
    }

    let methods = await transport.calledMethods()
    #expect(methods.count(where: { $0 == .finishUpload }) == 4)
    #expect(methods.count(where: { $0 == .getUploadState }) == 3)
  }

  @Test("stages an immutable source and cleans it up after completion")
  func stagesImmutableSource() async throws {
    let directory = FileManager.default.temporaryDirectory
      .appendingPathComponent("inline-native-upload-store-\(UUID().uuidString)")
    let source = directory.appendingPathComponent("source")
    let stagingRoot = directory.appendingPathComponent("staged")
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    try Data([1, 2, 3]).write(to: source)
    defer { try? FileManager.default.removeItem(at: directory) }

    let store = FileNativeUploadStagingStore(root: stagingRoot)
    let staged = try await store.stage(logicalID: "test-owner:photo:-2", sourceURL: source)
    try Data([9, 9, 9]).write(to: source, options: .atomic)
    #expect(try Data(contentsOf: staged) == Data([1, 2, 3]))

    let coordinator = DurableUploadCoordinator(
      transport: UploadRPCMock(),
      staging: store,
      ownerScope: { "test-owner" }
    )
    _ = try await coordinator.upload(
      NativeMediaUploadRequest(
        logicalID: "photo:-2",
        fileURL: source,
        fileName: "photo.jpg",
        mimeType: "image/jpeg",
        kind: .photo
      ),
      progress: { _, _ in }
    )
    #expect(FileManager.default.fileExists(atPath: staged.path) == false)
  }

  @Test("staged hashes survive relaunch and identity rotation without touching video or cancel records")
  func cachedStagedHashSurvivesRelaunch() async throws {
    let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: directory) }
    let source = directory.appendingPathComponent("source")
    try Data([1, 2, 3]).write(to: source)
    let root = directory.appendingPathComponent("staged")
    let logicalID = "1600:video_1"
    let store = FileNativeUploadStagingStore(root: root)
    let staged = try await store.stage(logicalID: logicalID, sourceURL: source)
    let probe = StagedHashProbe()
    let first = try await store.sourceHash(logicalID: logicalID, stagedURL: staged) {
      try await probe.read(at: $0)
    }
    try await store.recordPreparedVideo(.init(
      fileName: "video.mp4", mimeType: "video/mp4", width: 1280, height: 720, duration: 90
    ), logicalID: logicalID)
    let pendingID = Data(repeating: 3, count: 16)
    await store.recordPendingCancellation(uploadID: pendingID, owner: "1600")

    let restoredStore = FileNativeUploadStagingStore(root: root)
    let restored: any NativeUploadStaging = restoredStore
    await restored.invalidateIdentity(logicalID: logicalID)
    let second = try await restored.sourceHash(logicalID: logicalID, stagedURL: staged) {
      try await probe.read(at: $0)
    }
    #expect(first.0 == second.0 && first.1 == second.1)
    #expect(await probe.reads == 1)
    #expect(try await restored.identitySalt(logicalID: logicalID).count == 16)
    #expect(try await restoredStore.preparedVideo(logicalID: logicalID)?.1.width == 1280)
    #expect(await restored.pendingCancellationIDs(owner: "1600") == [pendingID])
    let otherBody = try await restored.stage(logicalID: "1700:video_1", sourceURL: source)
    _ = try await restored.sourceHash(logicalID: "1700:video_1", stagedURL: otherBody) {
      try await probe.read(at: $0)
    }
    #expect(await probe.reads == 2)

    await restored.discard(logicalID: logicalID)
    #expect(!FileManager.default.fileExists(atPath: staged.path))
    #expect(!FileManager.default.fileExists(atPath: staged.deletingPathExtension().appendingPathExtension("json").path))
    #expect(try await restoredStore.preparedVideo(logicalID: logicalID) == nil)
    #expect(try await restored.identitySalt(logicalID: logicalID).count == 16)
    #expect(await restored.pendingCancellationIDs(owner: "1600") == [pendingID])
  }

  @Test("legacy, malformed, foreign, and changed staged hash entries are recomputed", arguments: [
    "legacy", "malformed", "foreign-owner", "version", "short-digest", "size", "replacement", "same-size-restored-mtime",
  ])
  func invalidCachedStagedHashIsRecomputed(mode: String) async throws {
    let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: directory) }
    let source = directory.appendingPathComponent("source")
    try Data([1, 2, 3]).write(to: source)
    let store = FileNativeUploadStagingStore(root: directory.appendingPathComponent("staged"))
    let logicalID = "1600:document_1"
    let body = try await store.stage(logicalID: logicalID, sourceURL: source)
    let descriptor = body.deletingPathExtension().appendingPathExtension("json")
    let probe = StagedHashProbe()
    _ = try await store.sourceHash(logicalID: logicalID, stagedURL: body) { try await probe.read(at: $0) }
    switch mode {
    case "legacy":
      try Data("{\"byteCount\":3,\"sha256\":\"legacy\",\"stagedMtime\":0}".utf8).write(to: descriptor)
    case "malformed":
      try Data("broken".utf8).write(to: descriptor)
    case "foreign-owner", "version", "short-digest":
      var cached = try #require(JSONSerialization.jsonObject(with: Data(contentsOf: descriptor)) as? [String: Any])
      if mode == "foreign-owner" { cached["logicalKey"] = "other-account" }
      if mode == "version" { cached["version"] = 0 }
      if mode == "short-digest" { cached["sha256"] = Data([1]).base64EncodedString() }
      try JSONSerialization.data(withJSONObject: cached).write(to: descriptor)
    case "size":
      try Data([4, 5, 6, 7]).write(to: body)
    case "replacement":
      try Data([4, 5, 6]).write(to: body, options: .atomic)
    case "same-size-restored-mtime":
      var original = stat()
      let readResult = body.withUnsafeFileSystemRepresentation { lstat($0!, &original) }
      #expect(readResult == 0)
      let handle = try FileHandle(forWritingTo: body)
      try handle.write(contentsOf: Data([4, 5, 6]))
      let times = [original.st_atimespec, original.st_mtimespec]
      let restoreResult = times.withUnsafeBufferPointer { futimens(handle.fileDescriptor, $0.baseAddress!) }
      try handle.close()
      #expect(restoreResult == 0)
      var restored = stat()
      _ = body.withUnsafeFileSystemRepresentation { lstat($0!, &restored) }
      #expect(restored.st_size == original.st_size)
      #expect(restored.st_mtimespec.tv_sec == original.st_mtimespec.tv_sec)
      #expect(restored.st_mtimespec.tv_nsec == original.st_mtimespec.tv_nsec)
    default: Issue.record("Unknown cache fixture")
    }
    let refreshed = try await store.sourceHash(logicalID: logicalID, stagedURL: body) {
      try await probe.read(at: $0)
    }
    let current = try Data(contentsOf: body)
    #expect(refreshed.0 == Int64(current.count))
    #expect(refreshed.1 == Data(SHA256.hash(data: current)))
    #expect(await probe.reads == 2)
  }

  @Test("staged hashes reject unowned paths and mutation during the first read")
  func stagedHashRejectsUnownedOrChangingSource() async throws {
    let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: directory) }
    let source = directory.appendingPathComponent("source")
    try Data([1, 2, 3]).write(to: source)
    let store = FileNativeUploadStagingStore(root: directory.appendingPathComponent("staged"))
    let logicalID = "1600:document_1"
    let body = try await store.stage(logicalID: logicalID, sourceURL: source)
    let probe = StagedHashProbe()
    await #expect {
      try await store.sourceHash(logicalID: "1700:document_1", stagedURL: body) { try await probe.read(at: $0) }
    } throws: { error in
      if case NativeMediaUploadError.sourceChanged = error { true } else { false }
    }
    #expect(await probe.reads == 0)
    await #expect {
      try await store.sourceHash(logicalID: logicalID, stagedURL: body) { url in
        let original = try await probe.read(at: url)
        try Data([4, 5, 6, 7]).write(to: url)
        return original
      }
    } throws: { error in
      if case NativeMediaUploadError.sourceChanged = error { true } else { false }
    }
    #expect(!FileManager.default.fileExists(atPath: body.deletingPathExtension().appendingPathExtension("json").path))
    #expect(try Data(contentsOf: body) == Data([4, 5, 6, 7]))
  }

  @Test("cached byte counts still enforce the media limit before any RPC")
  func cachedHashPreservesSizeLimit() async throws {
    let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: directory) }
    let source = directory.appendingPathComponent("source")
    try Data([1, 2, 3]).write(to: source)
    let store = FileNativeUploadStagingStore(root: directory.appendingPathComponent("staged"))
    let body = try await store.stage(logicalID: "1600:document_1", sourceURL: source)
    let handle = try FileHandle(forWritingTo: body)
    try handle.truncate(atOffset: 500_000_001)
    try handle.close()
    _ = try await store.sourceHash(logicalID: "1600:document_1", stagedURL: body) { _ in
      (500_000_001, Data(repeating: 1, count: 32))
    }
    let transport = UploadRPCMock()
    let coordinator = DurableUploadCoordinator(transport: transport, staging: store, ownerScope: { "1600" })
    await #expect {
      try await coordinator.upload(NativeMediaUploadRequest(
        logicalID: "document_1", fileURL: source, fileName: "source", mimeType: "application/octet-stream", kind: .document
      ), progress: { _, _ in })
    } throws: { error in
      if case NativeMediaUploadError.fileTooLarge = error { true } else { false }
    }
    #expect(await transport.calledMethods().isEmpty)
  }

  @Test("only known full-allocation copies refuse insufficient capacity", arguments: [
    Int64?.some(0), .some(2), .some(3), .some(-1), .none,
  ], [Bool?.some(true), .some(false), .none])
  func stagingCapacityPreflight(capacity: Int64?, fullCopyRequired: Bool?) async throws {
    let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: directory) }
    let source = directory.appendingPathComponent("source")
    try Data([1, 2, 3]).write(to: source)
    let root = directory.appendingPathComponent("staged")
    let store = FileNativeUploadStagingStore(
      root: root, availableCapacity: { _ in capacity }, copyRequiresFullAllocation: { _, _ in fullCopyRequired }
    )
    let shouldRefuse = fullCopyRequired == true && (capacity.map { $0 >= 0 && $0 < 3 } ?? false)
    do {
      let body = try await store.stage(logicalID: "1600:document_1", sourceURL: source)
      #expect(!shouldRefuse)
      #expect(try Data(contentsOf: body) == Data([1, 2, 3]))
    } catch let error as CocoaError {
      #expect(shouldRefuse)
      #expect(error.code == .fileWriteOutOfSpace)
      #expect(try FileManager.default.contentsOfDirectory(at: root, includingPropertiesForKeys: nil).isEmpty)
    }
    #expect(try Data(contentsOf: source) == Data([1, 2, 3]))
  }

  @Test("low disk space cannot replace or remove an already-owned staged body")
  func stagingCapacityPreservesDurableBody() async throws {
    let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: directory) }
    let source = directory.appendingPathComponent("source")
    try Data([1, 2, 3]).write(to: source)
    let root = directory.appendingPathComponent("staged")
    let initial = FileNativeUploadStagingStore(root: root, availableCapacity: { _ in nil })
    let body = try await initial.stage(logicalID: "1600:document_1", sourceURL: source)
    try Data([4, 5, 6, 7]).write(to: source)
    let lowDisk = FileNativeUploadStagingStore(
      root: root, availableCapacity: { _ in 0 }, copyRequiresFullAllocation: { _, _ in true }
    )
    #expect(try await lowDisk.stage(logicalID: "1600:document_1", sourceURL: source) == body)
    #expect(try Data(contentsOf: body) == Data([1, 2, 3]))
  }

  @Test("same-device staging can proceed at low capacity and materializes selected symlinks")
  func stagingMaterializesSelectedSymlink() async throws {
    let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: directory) }
    let source = directory.appendingPathComponent("source")
    try Data([1, 2, 3]).write(to: source)
    let link = directory.appendingPathComponent("selected-link")
    try FileManager.default.createSymbolicLink(at: link, withDestinationURL: source)
    let store = FileNativeUploadStagingStore(
      root: directory.appendingPathComponent("staged"), availableCapacity: { _ in 0 }
    )
    let body = try await store.stage(logicalID: "1600:document_1", sourceURL: link)
    try Data([4, 5, 6]).write(to: source)
    let probe = StagedHashProbe()
    let result = try await store.sourceHash(logicalID: "1600:document_1", stagedURL: body) {
      try await probe.read(at: $0)
    }
    #expect(result.0 == 3)
    #expect(result.1 == Data(SHA256.hash(data: Data([1, 2, 3]))))
    #expect(try Data(contentsOf: body) == Data([1, 2, 3]))
  }

  @Test("legacy staged symlinks become independent bytes without changing durable sidecars")
  func cachedHashMaterializesLegacyStagedSymlink() async throws {
    let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: directory) }
    let source = directory.appendingPathComponent("source")
    try Data([1, 2, 3]).write(to: source)
    let root = directory.appendingPathComponent("staged")
    let store = FileNativeUploadStagingStore(root: root, availableCapacity: { _ in nil })
    let logicalID = "1600:video_legacy"
    let body = try await store.stage(logicalID: logicalID, sourceURL: source)
    try FileManager.default.removeItem(at: body)
    try FileManager.default.createSymbolicLink(at: body, withDestinationURL: source)
    try await store.recordPreparedVideo(.init(
      fileName: "video.mp4", mimeType: "video/mp4", width: 1280, height: 720, duration: 90
    ), logicalID: logicalID)
    await store.invalidateIdentity(logicalID: logicalID)
    let identity = try await store.identitySalt(logicalID: logicalID)
    let pendingID = Data(repeating: 3, count: 16)
    await store.recordPendingCancellation(uploadID: pendingID, owner: "1600")
    let probe = StagedHashProbe()
    let first = try await store.sourceHash(logicalID: logicalID, stagedURL: body) { try await probe.read(at: $0) }
    #expect(try body.resourceValues(forKeys: [.isSymbolicLinkKey]).isSymbolicLink == false)
    try Data([4, 5, 6]).write(to: source)
    let restoredStore = FileNativeUploadStagingStore(root: root)
    let restored: any NativeUploadStaging = restoredStore
    let second = try await restored.sourceHash(logicalID: logicalID, stagedURL: body) { try await probe.read(at: $0) }
    #expect(first.0 == second.0 && first.1 == second.1)
    #expect(await probe.reads == 1)
    #expect(try Data(contentsOf: body) == Data([1, 2, 3]))
    #expect(try await restored.identitySalt(logicalID: logicalID) == identity)
    #expect(try await restoredStore.preparedVideo(logicalID: logicalID)?.1.width == 1280)
    #expect(await restored.pendingCancellationIDs(owner: "1600") == [pendingID])
  }

  @Test("low capacity and cancellation preserve a legacy staged symlink and its durable sidecars", arguments: ["low-disk", "cancelled"])
  func failedLegacyMaterializationPreservesUpload(mode: String) async throws {
    let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: directory) }
    let source = directory.appendingPathComponent("source")
    try Data([1, 2, 3]).write(to: source)
    let root = directory.appendingPathComponent("staged")
    let store = FileNativeUploadStagingStore(
      root: root, availableCapacity: { _ in 0 }, copyRequiresFullAllocation: { _, _ in true }
    )
    let initial = FileNativeUploadStagingStore(root: root, availableCapacity: { _ in nil })
    let logicalID = "1600:video_legacy"
    let body = try await initial.stage(logicalID: logicalID, sourceURL: source)
    try FileManager.default.removeItem(at: body)
    try FileManager.default.createSymbolicLink(at: body, withDestinationURL: source)
    try await store.recordPreparedVideo(.init(
      fileName: "video.mp4", mimeType: "video/mp4", width: 1280, height: 720, duration: 90
    ), logicalID: logicalID)
    await store.invalidateIdentity(logicalID: logicalID)
    let identity = try await store.identitySalt(logicalID: logicalID)
    let pendingID = Data(repeating: 3, count: 16)
    await store.recordPendingCancellation(uploadID: pendingID, owner: "1600")
    let probe = StagedHashProbe()
    if mode == "cancelled" {
      let task = Task {
        withUnsafeCurrentTask { $0?.cancel() }
        return try await store.sourceHash(logicalID: logicalID, stagedURL: body) { try await probe.read(at: $0) }
      }
      await #expect(throws: CancellationError.self) { try await task.value }
      #expect(await probe.reads == 0)
    } else {
      _ = try await store.sourceHash(logicalID: logicalID, stagedURL: body) { try await probe.read(at: $0) }
      try Data([4, 5, 6]).write(to: source)
      let uncached = try await store.sourceHash(logicalID: logicalID, stagedURL: body) { try await probe.read(at: $0) }
      #expect(uncached.1 == Data(SHA256.hash(data: Data([4, 5, 6]))))
      #expect(await probe.reads == 2)
    }
    #expect(try body.resourceValues(forKeys: [.isSymbolicLinkKey]).isSymbolicLink == true)
    #expect(!FileManager.default.fileExists(atPath: body.deletingPathExtension().appendingPathExtension("json").path))
    #expect(try await store.identitySalt(logicalID: logicalID) == identity)
    #expect(try await store.preparedVideo(logicalID: logicalID)?.1.width == 1280)
    #expect(await store.pendingCancellationIDs(owner: "1600") == [pendingID])
    #expect(try FileManager.default.contentsOfDirectory(at: root, includingPropertiesForKeys: nil)
      .allSatisfy { !$0.lastPathComponent.hasPrefix("staging-") })
  }

  @Test("explicit cancel rotates the durable identity across a relaunch")
  func cancellationRotatesIdentity() async throws {
    let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: root) }
    let source = root.appendingPathComponent("source")
    try Data([1, 2, 3]).write(to: source)
    let stagingRoot = root.appendingPathComponent("staged")
    let transport = UploadRPCMock(processingForever: true)
    let coordinator = DurableUploadCoordinator(
      transport: transport, staging: FileNativeUploadStagingStore(root: stagingRoot), ownerScope: { "test-owner" }
    )
    let request = NativeMediaUploadRequest(
      logicalID: "document:cancel-restart", fileURL: source, fileName: "source",
      mimeType: "application/octet-stream", kind: .document
    )
    let task = Task { try await coordinator.upload(request, progress: { _, _ in }) }
    let deadline = ContinuousClock.now.advanced(by: .seconds(2))
    while !(await transport.calledMethods().contains(.finishUpload)), ContinuousClock.now < deadline {
      try await Task.sleep(for: .milliseconds(1))
    }
    task.cancel()
    await #expect(throws: CancellationError.self) { try await task.value }
    let relaunched = DurableUploadCoordinator(
      transport: transport, staging: FileNativeUploadStagingStore(root: stagingRoot),
      processingTimeout: .milliseconds(20), ownerScope: { "test-owner" }
    )
    do { _ = try await relaunched.upload(request, progress: { _, _ in }) }
    catch NativeMediaUploadError.processingTimedOut {}
    let ids = await transport.createdUploadIDs()
    #expect(ids.count == 2)
    #expect(ids.first != ids.last)
  }

  @Test("prepared video metadata and pending cancels persist with their owner")
  func durablePreparedVideoAndCancellation() async throws {
    let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: root) }
    let source = root.appendingPathComponent("video.mp4")
    try Data([1, 2, 3]).write(to: source)
    let store = FileNativeUploadStagingStore(root: root.appendingPathComponent("staged"))
    let logicalID = "1600:video_1"
    let staged = try await store.stage(logicalID: logicalID, sourceURL: source)
    try await store.recordPreparedVideo(.init(
      fileName: "video_1.mp4", mimeType: "video/mp4", width: 1280, height: 720, duration: 90
    ), logicalID: logicalID)
    let restored = FileNativeUploadStagingStore(root: root.appendingPathComponent("staged"))
    let (restoredURL, metadata) = try #require(await restored.preparedVideo(logicalID: logicalID))
    #expect(restoredURL == staged)
    #expect(metadata.width == 1280)
    #expect(metadata.duration == 90)
    #expect(try await restored.preparedVideo(logicalID: "1700:video_1") == nil)
    let uploadID = Data(repeating: 3, count: 16)
    await store.recordPendingCancellation(uploadID: uploadID, owner: "1600")
    #expect(await restored.pendingCancellationIDs(owner: "1600") == [uploadID])
    #expect(await restored.pendingCancellationIDs(owner: "1700").isEmpty)
    await restored.removePendingCancellation(uploadID: uploadID, owner: "1600")
    #expect(await store.pendingCancellationIDs(owner: "1600").isEmpty)
  }

  @Test("stale cancellation records cannot block still-active owners")
  func stalePendingCancellationDoesNotBlockBatch() async throws {
    let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: root) }
    let staging = FileNativeUploadStagingStore(root: root)
    await staging.recordPendingCancellation(uploadID: Data(repeating: 1, count: 16), owner: "1600")
    await staging.recordPendingCancellation(uploadID: Data(repeating: 2, count: 16), owner: "1600")
    await staging.recordPendingCancellation(uploadID: Data(repeating: 3, count: 16), owner: "1700")
    let transport = PendingCancelRPCMock()
    let coordinator = DurableUploadCoordinator(transport: transport, staging: staging, ownerScope: { "1600" })
    await coordinator.retryPendingCancellations()
    #expect(await transport.count() == 2)
    #expect(await staging.pendingCancellationIDs(owner: "1600").isEmpty)
    #expect(await staging.pendingCancellationIDs(owner: "1700").count == 1)
  }

  @Test("discards unaddressable staging when canceled before create")
  func cancelsAfterStaging() async throws {
    let source = FileManager.default.temporaryDirectory
      .appendingPathComponent("inline-native-upload-preflight-cancel-test-\(UUID().uuidString)")
    try Data([1, 2, 3]).write(to: source)
    defer { try? FileManager.default.removeItem(at: source) }

    let transport = UploadRPCMock()
    let staging = CancelingUploadStaging()
    let coordinator = DurableUploadCoordinator(
      transport: transport,
      staging: staging,
      ownerScope: { "test-owner" }
    )
    let upload = Task {
      try await coordinator.upload(
        NativeMediaUploadRequest(
          logicalID: "photo:preflight-cancel",
          fileURL: source,
          fileName: "photo.jpg",
          mimeType: "image/jpeg",
          kind: .photo
        ),
        progress: { _, _ in }
      )
    }

    let result = await upload.result
    guard case let .failure(error) = result else {
      Issue.record("Expected preflight cancellation")
      return
    }
    #expect(error is CancellationError)
    #expect(await staging.wasDiscarded())
    #expect(await transport.calledMethods().isEmpty)
  }

  @Test("cancels a transfer waiting for the global part limit without leaking a slot")
  func cancelsWaitingPartTransfer() async throws {
    let directory = FileManager.default.temporaryDirectory
      .appendingPathComponent("inline-native-upload-slots-\(UUID().uuidString)")
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: directory) }

    let transport = BlockingPartUploadRPCMock()
    let coordinator = DurableUploadCoordinator(
      transport: transport,
      staging: PassthroughUploadStaging(),
      ownerScope: { "test-owner" }
    )
    let window = DurableUploadCoordinator.initialPartWindow
    let sources = try (1 ... window + 1).map { value in
      let url = directory.appendingPathComponent("source-\(value)")
      try Data([UInt8(value)]).write(to: url)
      return url
    }
    let makeTask: @Sendable (Int) -> Task<UploadComplete, Error> = { index in
      let source = sources[index]
      return Task {
        try await coordinator.upload(
          NativeMediaUploadRequest(
            logicalID: "photo:slot-\(index)",
            fileURL: source,
            fileName: "photo.jpg",
            mimeType: "image/jpeg",
            kind: .photo
          ),
          progress: { _, _ in }
        )
      }
    }

    var tasks: [Task<UploadComplete, Error>] = []
    for index in 0 ..< window {
      tasks.append(makeTask(index))
      for _ in 0 ..< 200 {
        if (await transport.startedValues()).contains(UInt8(index + 1)) { break }
        try await Task.sleep(for: .milliseconds(5))
      }
      #expect((await transport.startedValues()).contains(UInt8(index + 1)))
    }
    #expect(await transport.startedValues().count == window)

    // A one-part file waits for a slot before its create, so it can still go inline.
    let fourthTask = makeTask(window)
    tasks.append(fourthTask)
    for _ in 0 ..< 200 {
      if await coordinator.waitingPartTransfers == 1 { break }
      try await Task.sleep(for: .milliseconds(5))
    }
    #expect(await coordinator.waitingPartTransfers == 1)
    #expect(await transport.createCount() == window)
    #expect(await transport.startedValues().count == window)

    let fourthCompletion = CompletionProbe()
    let fourthResult = Task {
      let result = await fourthTask.result
      await fourthCompletion.markCompleted()
      return result
    }
    fourthTask.cancel()
    for _ in 0 ..< 200 where !(await fourthCompletion.isCompleted()) {
      try await Task.sleep(for: .milliseconds(5))
    }
    #expect(await fourthCompletion.isCompleted())

    await transport.releaseAllParts()
    for task in tasks.prefix(window) {
      _ = try await task.value
    }
    let result = await fourthResult.value
    guard case .failure(let error) = result else {
      Issue.record("Expected the waiting upload to be cancelled")
      return
    }
    #expect(error is CancellationError)
    #expect(!(await transport.startedValues()).contains(UInt8(window + 1)))
    // Canceled before its create: nothing exists on the server to cancel.
    #expect(await transport.createCount() == window)
    #expect(await transport.cancelCount() == 0)
    #expect(await transport.finishCount() == window)
    #expect(await coordinator.waitingPartTransfers == 0)
  }

  @Test("part slots survive concurrent uploads cancelled at random points: no stall, no leaked slot")
  func partSlotsSurviveRandomCancellation() async throws {
    let directory = FileManager.default.temporaryDirectory
      .appendingPathComponent("inline-native-upload-slot-stress-\(UUID().uuidString)")
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: directory) }
    let source = directory.appendingPathComponent("source.bin")
    try Data(repeating: 9, count: StressPartUploadRPCMock.partSize * StressPartUploadRPCMock.partCount)
      .write(to: source)

    let transport = StressPartUploadRPCMock()
    let coordinator = DurableUploadCoordinator(
      transport: transport,
      staging: PassthroughUploadStaging(),
      ownerScope: { "test-owner" }
    )
    let upload: @Sendable (String) async throws -> UploadComplete = { id in
      try await coordinator.upload(
        NativeMediaUploadRequest(
          logicalID: "document:\(id)", fileURL: source, fileName: "stress.bin",
          mimeType: "application/octet-stream", kind: .document
        ),
        progress: { _, _ in }
      )
    }
    // Ends with `nil` if the task doesn't settle in time: a parked waiter nobody wakes.
    func settled<T: Sendable>(_ task: Task<T, Error>, within limit: Duration = .seconds(20)) async -> Result<T, Error>? {
      await withTaskGroup(of: Result<T, Error>?.self) { group in
        group.addTask { await task.result }
        group.addTask { try? await Task.sleep(for: limit); return nil }
        let first = await group.next() ?? nil
        group.cancelAll()
        return first
      }
    }

    var completed = 0
    for round in 0 ..< 15 {
      let tasks = (0 ..< 12).map { index in
        Task { try await upload("stress-\(round)-\(index)") }
      }
      for (index, task) in tasks.enumerated() where index % 3 == round % 3 {
        let delay = Int.random(in: 0 ... 4_000)
        Task.detached {
          try? await Task.sleep(for: .microseconds(delay))
          task.cancel()
        }
      }
      for task in tasks {
        guard let result = await settled(task) else {
          Issue.record("An upload stalled in round \(round) with \(await coordinator.waitingPartTransfers) waiting")
          return
        }
        if case .success = result { completed += 1 }
      }
      #expect(await coordinator.waitingPartTransfers == 0)
    }

    // Every slot came back: a fresh upload still runs a full window of parts and finishes.
    let last = Task { try await upload("stress-last") }
    guard case .success? = await settled(last) else {
      Issue.record("The upload after the cancellations didn't finish: a slot leaked")
      return
    }
    #expect(completed > 0)
    #expect(await transport.maxInFlight <= DurableUploadCoordinator.partWindowLimits.upperBound)
    #expect(await coordinator.waitingPartTransfers == 0)
  }

  @Test("a one-part file waits for a slot when the window is full, then still goes inline with create")
  func onePartFileWaitsForSlotAndGoesInline() async throws {
    let directory = FileManager.default.temporaryDirectory
      .appendingPathComponent("inline-native-upload-inline-wait-\(UUID().uuidString)")
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: directory) }

    let transport = BlockingPartUploadRPCMock()
    let coordinator = DurableUploadCoordinator(
      transport: transport,
      staging: PassthroughUploadStaging(),
      ownerScope: { "test-owner" }
    )
    let window = DurableUploadCoordinator.initialPartWindow
    let sources = try (1 ... window + 1).map { value in
      let url = directory.appendingPathComponent("source-\(value)")
      try Data([UInt8(value)]).write(to: url)
      return url
    }
    let makeTask: @Sendable (Int) -> Task<UploadComplete, Error> = { index in
      let source = sources[index]
      return Task {
        try await coordinator.upload(
          NativeMediaUploadRequest(
            logicalID: "photo:inline-wait-\(index)", fileURL: source, fileName: "photo.jpg",
            mimeType: "image/jpeg", kind: .photo
          ),
          progress: { _, _ in }
        )
      }
    }
    // This server ignores inline bodies, so each of the first uploads ends up holding a slot with
    // its part. Start them one at a time: slots go first come, first served.
    var tasks: [Task<UploadComplete, Error>] = []
    for index in 0 ..< window {
      tasks.append(makeTask(index))
      for _ in 0 ..< 200 {
        if (await transport.startedValues()).contains(UInt8(index + 1)) { break }
        try await Task.sleep(for: .milliseconds(5))
      }
    }
    #expect(await transport.startedValues().count == window)
    tasks.append(makeTask(window))
    for _ in 0 ..< 200 {
      if await coordinator.waitingPartTransfers == 1 { break }
      try await Task.sleep(for: .milliseconds(5))
    }
    #expect(await coordinator.waitingPartTransfers == 1)
    #expect(await transport.createCount() == window)

    await transport.releaseAllParts()
    for _ in 0 ..< 400 {
      if await transport.createCount() == window + 1, await transport.startedValues().count == window + 1 { break }
      try await Task.sleep(for: .milliseconds(5))
    }
    #expect(await transport.createCount() == window + 1)
    #expect(await transport.inlineCreateFlags() == Array(repeating: true, count: window + 1))
    await transport.releaseAllParts()
    for task in tasks {
      _ = try await task.value
    }
    #expect(await transport.finishCount() == window + 1)
    #expect(await coordinator.waitingPartTransfers == 0)
  }

  @Test("starts with the part window, grows it on fast parts, refills out of order, and finishes after every part")
  func pipelinesParts() async throws {
    let source = FileManager.default.temporaryDirectory
      .appendingPathComponent("inline-native-upload-pipeline-\(UUID().uuidString)")
    try Data(repeating: 7, count: 6 * 524_288).write(to: source)
    defer { try? FileManager.default.removeItem(at: source) }

    let transport = PipelinedPartUploadRPCMock()
    let progress = UploadProgressRecorder()
    let coordinator = DurableUploadCoordinator(
      transport: transport,
      staging: PassthroughUploadStaging(),
      ownerScope: { "test-owner" }
    )
    let upload = Task {
      try await coordinator.upload(
        NativeMediaUploadRequest(
          logicalID: "document:pipeline",
          fileURL: source,
          fileName: "proof.bin",
          mimeType: "application/octet-stream",
          kind: .document
        ),
        progress: { accepted, _ in progress.append(accepted) }
      )
    }

    // Generous: under a full parallel suite, task start-up can take well over a second.
    func waitForStarted(_ count: Int) async throws {
      for _ in 0 ..< 2_000 {
        if await transport.started().count == count { break }
        try await Task.sleep(for: .milliseconds(5))
      }
    }

    // The window starts at four parts. Each part is its own task waiting for a slot, so which
    // four start first isn't fixed; uploading out of order is fine.
    try await waitForStarted(4)
    let first = await transport.started()
    #expect(first.count == 4)
    #expect(Set(first).count == 4)
    #expect(await transport.finishCount() == 0)

    // A fast part grows the window to five: two parts take its place.
    let fast = first[1]
    await transport.release(fast)
    try await waitForStarted(6)
    #expect(Set(await transport.started()) == Set(0 ..< 6))
    #expect(await transport.finishCount() == 0)

    // Out of order, part 0 last unless it was the fast one.
    for part: UInt32 in [3, 2, 5, 4, 1, 0] where part != fast {
      await transport.release(part)
    }
    let complete = try await upload.value
    #expect(complete.fileUniqueID == "INP_pipeline")
    #expect(await transport.finishCount() == 1)
    #expect(progress.recordedValues() == (0 ... 6).map { Int64($0 * 524_288) })
  }

  @Test("the part window grows under 5 s, holds to 15 s, halves beyond, and stays within its limits")
  func partWindowRule() {
    #expect(DurableUploadCoordinator.adaptedPartWindow(4, after: .milliseconds(300)) == 5)
    // A long round trip alone keeps growing the window.
    #expect(DurableUploadCoordinator.adaptedPartWindow(4, after: .milliseconds(2_500)) == 5)
    #expect(DurableUploadCoordinator.adaptedPartWindow(8, after: .milliseconds(300)) == 8)
    #expect(DurableUploadCoordinator.adaptedPartWindow(4, after: .seconds(10)) == 4)
    #expect(DurableUploadCoordinator.adaptedPartWindow(4, after: .seconds(20)) == 2)
    #expect(DurableUploadCoordinator.adaptedPartWindow(2, after: .seconds(20)) == 2)
  }
}

struct PreparedVideoStagingVersionTests {
  @Test("a video descriptor from an older build has no version, so its staged body isn't reused")
  func olderDescriptorIsStale() throws {
    let older = Data(#"{"fileName":"IMG_1.MOV","mimeType":"video/quicktime","width":1920,"height":1080,"duration":12}"#.utf8)
    let decoded = try JSONDecoder().decode(FileNativeUploadStagingStore.PreparedVideo.self, from: older)
    #expect(decoded.version == nil)
    #expect(decoded.version != FileNativeUploadStagingStore.PreparedVideo.currentVersion)

    let current = FileNativeUploadStagingStore.PreparedVideo(
      fileName: "video_1.mp4", mimeType: "video/mp4", width: 1280, height: 720, duration: 12,
      version: FileNativeUploadStagingStore.PreparedVideo.currentVersion
    )
    let roundTrip = try JSONDecoder().decode(
      FileNativeUploadStagingStore.PreparedVideo.self,
      from: JSONEncoder().encode(current)
    )
    #expect(roundTrip.version == FileNativeUploadStagingStore.PreparedVideo.currentVersion)
  }
}
