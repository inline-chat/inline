import Foundation
import InlineProtocol
import protocol SwiftProtobuf.Message
import Testing

@testable import RealtimeCore

/// Replays every script in `conformance/realtime`: what was done to the Rust
/// core, and exactly what it asked for in return. The format is described there.
@Suite struct ConformanceTests {
  /// `REALTIME_TRACES` replays another directory, such as a large lab recording.
  static let directory = ProcessInfo.processInfo.environment["REALTIME_TRACES"].map { URL(filePath: $0) }
    ?? URL(filePath: #filePath).appending(path: "../../../../../conformance/realtime").standardized

  static let scripts = (try? FileManager.default.contentsOfDirectory(atPath: directory.path))?
    .filter { $0.hasSuffix(".json") }.sorted() ?? []

  @Test func scriptsExist() {
    #expect(Self.scripts.count > 20)
  }

  @Test(arguments: scripts)
  func replays(_ name: String) throws {
    let data = try Data(contentsOf: Self.directory.appending(path: name))
    let script = try JSONDecoder().decode(JSON.self, from: data)
    var core = ClientCore(
      config: CoreConfig(script["config"]),
      restored: RestoredState(script["restored"]),
      now: script["start"].int,
      random: CoreRandom(seed: script["seed"].uint)
    )
    for (index, step) in script["steps"].array.enumerated() {
      let id = core.perform(step["do"], now: step["at"].int)
      try #require(id == step["id"].optionalInt, "step \(index) \(step["do"]) made \(id ?? -1)")
      for (position, expected) in step["out"].array.enumerated() {
        let actual = JSON(core.takeOutput())
        try #require(
          actual.matches(expected),
          "step \(index) \(step["do"]), output \(position):\n  expected \(expected)\n  got      \(actual)"
        )
      }
    }
  }
}

// MARK: - The scripts' JSON

indirect enum JSON: Equatable, Decodable, CustomStringConvertible {
  case null
  case bool(Bool)
  case int(Int64)
  case uint(UInt64)
  case string(String)
  case list([JSON])
  case object([String: JSON])

  init(from decoder: any Decoder) throws {
    let value = try decoder.singleValueContainer()
    if value.decodeNil() {
      self = .null
    } else if let bool = try? value.decode(Bool.self) {
      self = .bool(bool)
    } else if let int = try? value.decode(Int64.self) {
      self = .int(int)
    } else if let uint = try? value.decode(UInt64.self) {
      self = .uint(uint)
    } else if let string = try? value.decode(String.self) {
      self = .string(string)
    } else if let list = try? value.decode([JSON].self) {
      self = .list(list)
    } else {
      self = try .object(value.decode([String: JSON].self))
    }
  }

  var description: String {
    switch self {
    case .null: "null"
    case let .bool(value): "\(value)"
    case let .int(value): "\(value)"
    case let .uint(value): "\(value)"
    case let .string(value): "\"\(value)\""
    case let .list(values): "[" + values.map(\.description).joined(separator: ",") + "]"
    case let .object(values): "{" + values.map { "\"\($0)\":\($1)" }.sorted().joined(separator: ",") + "}"
    }
  }

  subscript(key: String) -> JSON {
    if case let .object(values) = self { values[key] ?? .null } else { .null }
  }

  subscript(index: Int) -> JSON {
    if case let .list(values) = self, index < values.count { values[index] } else { .null }
  }

  var array: [JSON] { if case let .list(values) = self { values } else { [] } }
  var flag: Bool { self == .bool(true) }
  var optionalInt: Int64? { if case let .int(value) = self { value } else { nil } }
  var int: Int64 { optionalInt ?? 0 }
  var uint: UInt64 {
    switch self {
    case let .uint(value): value
    case let .int(value): UInt64(value)
    default: 0
    }
  }

  var optionalString: String? { if case let .string(value) = self { value } else { nil } }
  var string: String { optionalString ?? "" }

  /// Equal, allowing for encoders that order a message's fields differently.
  func matches(_ other: JSON) -> Bool {
    if self == other { return true }
    switch (self, other) {
    case let (.list(left), .list(right)):
      return left.count == right.count && zip(left, right).allSatisfy { $0.matches($1) }
    case let (.string(left), .string(right)):
      guard let left = Data(base64Encoded: left), let right = Data(base64Encoded: right),
            left.count == right.count
      else { return false }
      func same<M: SwiftProtobuf.Message & Equatable>(_: M.Type) -> Bool {
        guard let left = try? M(serializedBytes: left), let right = try? M(serializedBytes: right)
        else { return false }
        return left == right
      }
      return same(Update.self) || same(RpcResult.self) || same(RpcCall.self) || same(RpcError.self)
        || same(UpdateSidecars.self)
    default:
      return false
    }
  }

  func message<M: SwiftProtobuf.Message>(_: M.Type = M.self) -> M {
    do {
      return try M(serializedBytes: Data(base64Encoded: string) ?? Data())
    } catch {
      fatalError("a script holds a message this build cannot read: \(error)")
    }
  }
}

// MARK: - Steps

extension CoreConfig {
  init(_ json: JSON) {
    self.init()
    if json["bootstrap"].string == "Snapshot" { sync.bootstrap = .snapshot }
    if json["syncs"] == .bool(false) { sync.isEnabled = false }
    if let limit = json["pageLimit"].optionalInt { sync.pageLimit = Int32(limit) }
  }
}

extension RestoredState {
  init(_ json: JSON) {
    self.init(
      lastSyncDate: json["lastSyncDate"].int,
      cursors: Dictionary(uniqueKeysWithValues: json["cursors"].array.map {
        (BucketKey($0[0]), Cursor(seq: $0[1].int, date: $0[2].int))
      }),
      directChats: json["directChats"].array.map { ($0[0].int, $0[1].int) }
    )
  }
}

extension BucketKey {
  init(_ json: JSON) {
    let parts = json.string.split(separator: ":")
    let id = parts.count > 1 ? Int64(parts[1])! : 0
    switch parts[0] {
    case "user": self = .user
    case "space": self = .space(id)
    case "chat": self = .chat(.chat(id))
    case "dm": self = .chat(.user(id))
    default: fatalError("unknown bucket \(json)")
    }
  }

  var json: JSON {
    switch self {
    case .user: "user"
    case let .space(id): .string("space:\(id)")
    case let .chat(.chat(id)): .string("chat:\(id)")
    case let .chat(.user(id)): .string("dm:\(id)")
    }
  }
}

extension Replay {
  init(_ json: JSON) {
    switch json.string {
    case "Read": self = .read
    case "Safe": self = .safe
    case "IfLost": self = .ifLost
    case "Once": self = .once
    default: fatalError("unknown replay \(json)")
    }
  }
}

extension OperationID {
  init(_ json: JSON) {
    let parts = json.string.split(separator: ":")
    self.init(instance: UInt32(parts[0], radix: 16)!, serial: UInt64(parts[1])!)
  }

  var json: JSON {
    let hex = String(instance, radix: 16)
    return .string(String(repeating: "0", count: 8 - hex.count) + hex + ":\(serial)")
  }
}

extension StoreResult {
  init(_ json: JSON) {
    switch json[0].string {
    case "Done": self = .done
    case "Committed": self = .committed(Cursor(seq: json[1].int, date: json[2].int), probe: json[3].flag)
    case "Conflict": self = .conflict(current: Cursor(seq: json[1].int, date: json[2].int))
    case "Failed": self = .failed(permanent: json[1].flag)
    default: fatalError("unknown store result \(json)")
    }
  }
}

extension ClientCore {
  /// Does one step and returns the number it made, if any.
  mutating func perform(_ step: JSON, now: Millis) -> Int64? {
    let (one, two, three) = (step[1], step[2], step[3])
    func attempt() -> Attempt { Attempt(one.uint) }
    func call() -> CallID { CallID(one.uint) }
    func item() -> ItemID { ItemID(one.uint) }
    func updates() -> [Update] { one.array.map { $0.message() } }
    let input: Input
    switch step[0].string {
    case "Call":
      let kinds: [String: CallClass] = ["Direct": .direct, "Sync": .sync, "Outbox": .outbox]
      let options = CallOptions(kind: kinds[two.string]!, replay: Replay(three), timeout: step[4].optionalInt)
      return Int64(self.call(one.message(), options, now: now).value)
    case "CancelCall":
      cancelCall(call(), now: now)
      return nil
    case "Submit":
      let ephemeral = one["ephemeral"]
      return Int64(submit(
        OutboxItem(
          lane: one["lane"].optionalString,
          pipelined: one["pipelined"].flag,
          replay: Replay(one["replay"]),
          blocked: one["blocked"] == .null ? nil : .init(until: one["blocked"]["until"].optionalInt),
          ephemeral: ephemeral == .null ? nil : .init(
            key: ephemeral["key"].optionalString,
            expiresAt: ephemeral["expiresAt"].int
          ),
          maybeSent: one["maybeSent"].flag
        ),
        now: now
      ).value)
    case "Unblock":
      unblock(item(), lane: two.optionalString, now: now)
      return nil
    case "CancelItem":
      return cancelItem(item(), now: now) ? 1 : 0
    case "Discover":
      discover(now: now)
      return nil
    case "SeedCurrent":
      seedCurrent(now: now)
      return nil
    case "Retire":
      retire(BucketKey(one), now: now)
      return nil
    case "Moved":
      moved(BucketKey(one), to: Cursor(seq: two.int, date: three.int), now: now)
      return nil
    case "DirectChat":
      directChat(chatID: one.int, userID: two.int, now: now)
      return nil
    case "Apply":
      return Int64(apply(updates(), timeout: two.optionalInt, now: now).value)
    case "Reach":
      return Int64(reach(BucketKey(one), seq: two.int, timeout: three.optionalInt, now: now).value)

    case "SignedIn": input = .signedIn(one.flag)
    case "Foreground": input = .foreground(one.flag)
    case "Hold": input = .hold(one.flag)
    case "Network": input = .network(one.flag)
    case "RouteChanged": input = .routeChanged
    case "Wake": input = .wake
    case "Progress": input = .progress(attempt())
    case "Ready": input = .ready(attempt(), ordered: two.flag)
    case "Heard": input = .heard(attempt())
    case "Pong": input = .pong(attempt())
    case "Closed":
      input = .closed(attempt(), two.optionalInt.map { .server(UInt16($0)) } ?? (two == "Error" ? .error : .keyLost))
    case "Acked": input = .acked(call())
    case "Answered":
      input = .answered(call(), two[0] == "Ok" ? .result(two[1].message()) : .error(two[1].message()))
    case "Refused": input = .refused(call())
    case "Released": input = .released(call(), transmitted: two.flag)
    case "Updates": input = .updates(updates())
    case "Stored": input = .stored(OperationID(one), StoreResult(two))
    case "Prepared": input = .prepared(item(), two == .null ? nil : two.message())
    case "Applied": input = .applied(item())
    case "Timeout": input = .timeout
    default: fatalError("unknown step \(step)")
    }
    handle(input, now: now)
    return nil
  }
}

// MARK: - Outputs

extension JSON: ExpressibleByStringLiteral, ExpressibleByArrayLiteral {
  init(stringLiteral value: String) { self = .string(value) }
  init(arrayLiteral elements: JSON...) { self = .list(elements) }

  init(_ value: Int64?) { self = value.map(JSON.int) ?? .null }
  init(_ value: UInt64) { self = .int(Int64(value)) }

  static func wire(_ message: some SwiftProtobuf.Message) -> JSON {
    // The message was just built or read: it encodes.
    // swiftlint:disable:next force_try
    .string(try! message.serializedData().base64EncodedString())
  }

  static func capitalized(_ name: some Any) -> JSON {
    let name = "\(name)"
    return .string(name.prefix(1).uppercased() + name.dropFirst())
  }

  init(_ cursor: Cursor) { self = [.int(cursor.seq), .int(cursor.date)] }

  init(_ answer: Answer) {
    switch answer {
    case let .result(result): self = ["Ok", .wire(result)]
    case let .error(error): self = ["Error", .wire(error)]
    }
  }

  init(_ outcome: CallOutcome) {
    switch outcome {
    case let .answered(answer): self = ["Answered", JSON(answer)]
    case .unknown: self = ["Unknown"]
    case let .expired(sent): self = ["Expired", .bool(sent)]
    case .refused: self = ["Refused"]
    case .unsent: self = ["Unsent"]
    case .full: self = ["Full"]
    case let .cancelled(sent): self = ["Cancelled", .bool(sent)]
    }
  }

  init(_ settlement: Settlement) {
    switch settlement {
    case .done: self = ["Done"]
    case let .rejected(answer): self = ["Rejected", JSON(answer)]
    case .unknown: self = ["Unknown"]
    case .expired: self = ["Expired"]
    case .cancelled: self = ["Cancelled"]
    case .unprepared: self = ["Unprepared"]
    }
  }

  init(_ write: StoreWrite) {
    switch write {
    case let .apply(key, fetched, expected, through, updates, sidecars):
      self = [
        "Apply", key.json, fetched ? "Fetched" : "Live", JSON(expected), JSON(through),
        .list(updates.map { .wire($0) }), sidecars.map { .wire($0) } ?? .null,
      ]
    case let .applyDirect(updates): self = ["ApplyDirect", .list(updates.map { .wire($0) })]
    case let .repair(key, expected, target, reason):
      self = ["Repair", key.json, JSON(expected), JSON(target), .capitalized(reason)]
    case let .seed(key, expected, cursor): self = ["Seed", key.json, JSON(expected), JSON(cursor)]
    case let .saveCheckpoint(date): self = ["SaveCheckpoint", .int(date)]
    }
  }

  init(_ output: ClientCore.Output) {
    switch output {
    case let .open(attempt): self = ["Open", JSON(attempt.value)]
    case let .close(attempt, reason): self = ["Close", JSON(attempt.value), .capitalized(reason)]
    case let .ping(attempt): self = ["Ping", JSON(attempt.value)]
    case let .send(call, request): self = ["Send", JSON(call.value), .wire(request)]
    case let .forget(call): self = ["Forget", JSON(call.value)]
    case let .finished(call, outcome): self = ["Finished", JSON(call.value), JSON(outcome)]
    case let .store(id, write): self = ["Store", id.json, JSON(write)]
    case let .prepare(item): self = ["Prepare", JSON(item.value)]
    case let .apply(item, result): self = ["Apply", JSON(item.value), .wire(result)]
    case let .unsent(item): self = ["Unsent", JSON(item.value)]
    case let .settled(item, settlement): self = ["Settled", JSON(item.value), JSON(settlement)]
    case let .reached(wait, end): self = ["Reached", JSON(wait.value), .capitalized(end)]
    case let .status(status): self = ["Status", .capitalized(status.link), .bool(status.isCatchingUp)]
    case let .problem(key, problem): self = ["Problem", key?.json ?? .null, .capitalized(problem.name)]
    case let .timeout(deadline): self = ["Timeout", JSON(deadline)]
    }
  }
}
