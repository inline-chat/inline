// Host harness for inline-ffi: drives two accounts through the generated
// Swift bindings against a local Inline server, the way an app would.
//
// Usage: harness <api-base-url> <realtime-url> <server-log> <work-dir>
// The server must run in development so it logs login codes instead of
// emailing them; the harness reads them from <server-log>.

import Foundation

setvbuf(stdout, nil, _IOLBF, 0)

let args = CommandLine.arguments
guard args.count == 5 else {
    print("usage: harness <api-base-url> <realtime-url> <server-log> <work-dir>")
    exit(2)
}
let apiBase = args[1]
let realtimeURL = args[2]
let serverLog = args[3]
let workDir = args[4]

var failures = 0
func check(_ condition: Bool, _ label: String) {
    print("\(condition ? "PASS" : "FAIL")  \(label)")
    if !condition { failures += 1 }
}
func ms(_ start: Date) -> String { String(format: "%.0f ms", Date().timeIntervalSince(start) * 1000) }

/// Collects events and lets the harness wait for one that matches.
final class Sink: EventSink, @unchecked Sendable {
    let name: String
    private let lock = NSLock()
    private var events: [(Date, CoreEvent)] = []
    var onCoreThread = true

    init(name: String) { self.name = name }

    func onEvent(event: CoreEvent) {
        if Thread.current.name != "inline-core" { onCoreThread = false }
        lock.lock(); events.append((Date(), event)); lock.unlock()
    }

    func snapshot() -> [CoreEvent] { lock.lock(); defer { lock.unlock() }; return events.map { $0.1 } }

    func wait(timeout: TimeInterval, _ match: (CoreEvent) -> Bool) async -> (Date, CoreEvent)? {
        let deadline = Date().addingTimeInterval(timeout)
        while Date() < deadline {
            let found = lock.withLock { events.first { match($0.1) } }
            if let found { return found }
            try? await Task.sleep(nanoseconds: 20_000_000)
        }
        return nil
    }
}

func storedText(_ event: CoreEvent) -> (Int64, String)? {
    if case let .messageStored(message) = event, let text = message.text { return (message.chatId, text) }
    return nil
}

/// Size of the server log, to find the code a later login request prints.
func logSize() -> UInt64 {
    ((try? FileManager.default.attributesOfItem(atPath: serverLog))?[.size] as? UInt64) ?? 0
}

/// Reads the first login code the dev server logged after `offset`. The log
/// redacts the address, so sign-ins run one at a time.
func loginCode(after offset: UInt64) async -> String? {
    let ansi = try! NSRegularExpression(pattern: "\u{1B}\\[[0-9;]*m")
    let codePattern = try! NSRegularExpression(pattern: "code: ([0-9]+)")
    for _ in 0..<100 {
        if let handle = FileHandle(forReadingAtPath: serverLog) {
            try? handle.seek(toOffset: offset)
            let data = handle.readDataToEndOfFile()
            try? handle.close()
            let raw = String(decoding: data, as: UTF8.self)
            let text = ansi.stringByReplacingMatches(in: raw, range: NSRange(raw.startIndex..., in: raw), withTemplate: "")
            if let first = codePattern.firstMatch(in: text, range: NSRange(text.startIndex..., in: text)),
               let range = Range(first.range(at: 1), in: text) {
                return String(text[range])
            }
        }
        try? await Task.sleep(nanoseconds: 100_000_000)
    }
    return nil
}

/// The server's pinned Inline Protocol keys, from its well-known document.
let serverKeys: [ServerKey] = {
    let origin = URL(string: apiBase)!.deletingLastPathComponent()
    let url = origin.appendingPathComponent(".well-known/inline-protocol")
    let data = try! Data(contentsOf: url)
    let document = try! JSONSerialization.jsonObject(with: data) as! [String: Any]
    let ring = document["rsaPublicKeyRing"] as! [[String: String]]
    return ring.map { ServerKey(modulus: $0["modulus"]!, exponent: $0["exponent"]!, fingerprint: $0["fingerprint"]!) }
}()

func config(_ name: String) -> CoreConfig {
    CoreConfig(
        dataDir: "\(workDir)/\(name)", apiBaseUrl: apiBase, realtimeUrl: realtimeURL,
        clientName: "inline-ffi-harness", clientVersion: "0.1", deviceId: "ffi-harness-\(name)", deviceName: "ffi harness \(name)",
        serverKeys: serverKeys)
}

func signIn(_ core: InlineCore, _ email: String) async throws -> Int64 {
    let offset = logSize()
    let challenge: LoginChallenge
    do { challenge = try await core.startEmailLogin(email: email) } catch {
        print("      start_email_login failed: \(error)")
        throw error
    }
    guard let code = await loginCode(after: offset) else { throw NSError(domain: "harness", code: 1) }
    let account = try await core.finishEmailLogin(email: email, code: code, challengeToken: challenge.challengeToken)
    return account.userId
}

let nonce = String(Int(Date().timeIntervalSince1970))
let emailA = "ffi-a-\(nonce)@inline.test"
let emailB = "ffi-b-\(nonce)@inline.test"
// The server allows few login challenges per network, so runs reuse each
// account (resume) unless HARNESS_FRESH=1 or it has none stored yet.
if ProcessInfo.processInfo.environment["HARNESS_FRESH"] == "1" { try? FileManager.default.removeItem(atPath: workDir) }

// 1. Sign in two accounts, or resume them.
let sinkA = Sink(name: "A")
let sinkB = Sink(name: "B")
let coreA = try InlineCore(config: config("a"), sink: sinkA)
var coreB = try InlineCore(config: config("b"), sink: sinkB)
check(coreA.status() != .connected, "a new core starts disconnected")

func account(_ core: InlineCore, _ name: String, _ email: String) async throws -> Int64 {
    let idFile = "\(workDir)/\(name).id"
    let start = Date()
    if let raw = try? String(contentsOfFile: idFile, encoding: .utf8), let id = Int64(raw) {
        let status = try await core.resume()
        print("      resumed \(name): \(ms(start)) → \(status)")
        check(status == .connected, "stored session \(name) resumed")
        return id
    }
    check(try core.dialogs(limit: 50).dialogs.isEmpty, "a new database (\(name)) reads an empty chat list")
    let id = try await signIn(core, email)
    print("      sign-in \(name) (code round trip + connect): \(ms(start))")
    try "\(id)".write(toFile: idFile, atomically: true, encoding: .utf8)
    return id
}
let userA = try await account(coreA, "a", emailA)
let userB = try await account(coreB, "b", emailB)
check(userA > 0 && userB > 0 && userA != userB, "both accounts signed in (A=\(userA), B=\(userB))")
check(coreA.status() == .connected && coreB.status() == .connected, "both cores report connected")

// 2. A opens a DM with B and sends; B gets it live.
let chat = try await coreA.openDirectChat(userId: userB)
check(chat > 0, "A opened the direct chat \(chat)")
let hello = "hello from A \(nonce)"
var start = Date()
let sent = try await coreA.sendText(chatId: chat, text: hello)
let sendLatency = ms(start)
check(sent.messageId != nil && (sent.state == .completed || sent.state == .acked), "A's send completed with id \(sent.messageId.map(String.init) ?? "nil") state \(sent.state) in \(sendLatency)")
let liveB = await sinkB.wait(timeout: 15) { storedText($0)?.1 == hello }
check(liveB != nil, "B received A's message live through the event sink")
if let liveB { print("      live push A→B: \(String(format: "%.0f ms", liveB.0.timeIntervalSince(start) * 1000)) after send start") }
let ownStored = await sinkA.wait(timeout: 5) { storedText($0)?.1 == hello }
check(ownStored != nil, "A's sink saw its own message stored")
let sendEvents = sinkA.snapshot().compactMap { event -> SendState? in
    if case let .sendStateChanged(transactionId, state, _) = event, transactionId == sent.transactionId { return state }
    return nil
}
check(!sendEvents.isEmpty, "A's sink saw the send transaction states \(sendEvents)")

// 3. Sync readers see the stored state on both sides.
let pageB = try coreB.messages(chatId: chat, beforeMessageId: nil, limit: 20)
check(pageB.messages.contains { $0.text == hello && !$0.isOutgoing && $0.senderId == userA }, "B's local history has the incoming message")
let pageA = try coreA.messages(chatId: chat, beforeMessageId: nil, limit: 20)
check(pageA.messages.contains { $0.text == hello && $0.isOutgoing }, "A's local history has the outgoing message")

// 4. B replies; A gets it live.
let reply = "reply from B \(nonce)"
start = Date()
_ = try await coreB.sendText(chatId: chat, text: reply)
let liveA = await sinkA.wait(timeout: 15) { storedText($0)?.1 == reply }
check(liveA != nil, "A received B's reply live")
if let liveA { print("      live push B→A: \(String(format: "%.0f ms", liveA.0.timeIntervalSince(start) * 1000)) after send start") }
try? await Task.sleep(nanoseconds: 1_000_000_000)
let helloStoredAtA = sinkA.snapshot().filter { storedText($0)?.1 == hello }.count
let replyStoredAtA = sinkA.snapshot().filter { storedText($0)?.1 == reply }.count
print("      probe: at A, own message stored \(helloStoredAtA)x, reply stored \(replyStoredAtA)x")

// 4b. Edits, reactions, reads and deletes reach the other side, and a
//     reply right after our own edit or reaction still arrives at once
//     (their results move the sync cursor too, so it is not a gap).
let edited = "hello from A, edited \(nonce)"
try await coreA.editText(chatId: chat, messageId: sent.messageId!, text: edited)
let editAtB = await sinkB.wait(timeout: 15) { storedText($0)?.1 == edited }
check(editAtB != nil, "B received A's edit live")
let afterEdit = "after edit \(nonce)"
start = Date()
_ = try await coreB.sendText(chatId: chat, text: afterEdit)
if let got = await sinkA.wait(timeout: 15, { storedText($0)?.1 == afterEdit }) {
    let latency = got.0.timeIntervalSince(start) * 1000
    check(latency < 300, String(format: "a reply right after A's edit reached A in %.0f ms (under the 300 ms gap wait)", latency))
} else { check(false, "a reply right after A's edit reached A") }

try await coreB.react(chatId: chat, messageId: sent.messageId!, reaction: "👍", remove: false)
let reactAtA = await sinkA.wait(timeout: 15) {
    if case let .reactionChanged(c, m, u, r, removed) = $0 { return c == chat && m == sent.messageId! && u == userB && r == "👍" && !removed }
    return false
}
check(reactAtA != nil, "A received B's reaction live")
let afterReact = "after react \(nonce)"
start = Date()
_ = try await coreA.sendText(chatId: chat, text: afterReact)
if let got = await sinkB.wait(timeout: 15, { storedText($0)?.1 == afterReact }) {
    let latency = got.0.timeIntervalSince(start) * 1000
    check(latency < 300, String(format: "a message right after B's reaction reached B in %.0f ms", latency))
} else { check(false, "a message right after B's reaction reached B") }

try await coreB.markRead(chatId: chat, maxMessageId: nil)
let readAtB = await sinkB.wait(timeout: 15) { if case let .readStateChanged(c) = $0 { return c == chat }; return false }
check(readAtB != nil, "B's own read arrived as ReadStateChanged")

let doomed = try await coreA.sendText(chatId: chat, text: "to be deleted \(nonce)")
_ = await sinkB.wait(timeout: 15) { storedText($0)?.1 == "to be deleted \(nonce)" }
try await coreA.deleteMessage(chatId: chat, messageId: doomed.messageId!)
let deleteAtB = await sinkB.wait(timeout: 15) {
    if case let .messageDeleted(c, m) = $0 { return c == chat && m == doomed.messageId! }
    return false
}
check(deleteAtB != nil, "B received A's delete live")
let afterDelete = try coreB.messages(chatId: chat, beforeMessageId: nil, limit: 50)
check(!afterDelete.messages.contains { $0.messageId == doomed.messageId! }, "B's local history no longer has the deleted message")
let editedLocal = try coreB.messages(chatId: chat, beforeMessageId: nil, limit: 50)
check(editedLocal.messages.contains { $0.messageId == sent.messageId! && $0.text == edited }, "B's local history has the edited text")

// 5. B goes offline; A sends three; B reopens, draws its first frame from
//    disk, resumes and catches up.
try coreB.shutdown()
try coreB.shutdown()
check(true, "shutdown is idempotent")
do {
    _ = try await coreB.refreshDialogs(limit: 10)
    check(false, "calls after shutdown fail")
} catch CoreError.Closed {
    check(true, "calls after shutdown fail with Closed")
}
let offlineCount = Int(ProcessInfo.processInfo.environment["HARNESS_OFFLINE"] ?? "") ?? 3
let offline = (1...offlineCount).map { "offline \($0) \(nonce)" }
start = Date()
var blockStart = Date()
for (index, text) in offline.enumerated() {
    do {
        _ = try await coreA.sendText(chatId: chat, text: text)
    } catch {
        print("      send \(index + 1) failed: \(error)")
        throw error
    }
    if (index + 1) % 50 == 0 {
        print("      sends \(index - 48)-\(index + 1): \(ms(blockStart))")
        blockStart = Date()
    }
}
print("      A sent \(offlineCount) while B was offline: \(ms(start))")

let sinkB2 = Sink(name: "B2")
start = Date()
coreB = try InlineCore(config: config("b"), sink: sinkB2)
let firstFrame = try coreB.dialogs(limit: 50)
let firstFrameTime = ms(start)
check(firstFrame.dialogs.contains { $0.chatId == chat }, "reopened B draws the chat list from disk before connecting (\(firstFrameTime) open + read)")
let cachedHistory = try coreB.messages(chatId: chat, beforeMessageId: nil, limit: 50)
check(cachedHistory.messages.contains { $0.text == reply }, "reopened B reads cached history before connecting")
start = Date()
let resumed = try await coreB.resume()
print("      resume B: \(ms(start)) → \(resumed)")
check(resumed == .connected, "B resumed the stored session")
var caughtUp = 0
for text in offline where await sinkB2.wait(timeout: 30, { storedText($0)?.1 == text }) != nil { caughtUp += 1 }
print("      catch-up of \(offlineCount) after resume: \(ms(start))")
check(caughtUp == offline.count, "B caught up \(caughtUp)/\(offline.count) messages sent while it was offline")
let afterCatchUp = try coreB.messages(chatId: chat, beforeMessageId: nil, limit: UInt32(offlineCount + 50))
let texts = afterCatchUp.messages.compactMap { $0.text }
check(offline.allSatisfy(texts.contains), "B's local history has the offline messages")
let ids = afterCatchUp.messages.map { $0.messageId }
check(ids == ids.sorted() && Set(ids).count == ids.count, "B's history is ordered with no duplicates (\(ids.count) messages)")
let duplicateDeliveries = offline.map { text in sinkB2.snapshot().filter { storedText($0)?.1 == text }.count }
check(duplicateDeliveries.allSatisfy { $0 == 1 }, "each caught-up message was delivered exactly once")

// 6. Network reads also work through the bindings.
let remoteDialogs = try await coreB.refreshDialogs(limit: 20)
check(remoteDialogs.dialogs.contains { $0.chatId == chat }, "refresh_dialogs returns the chat from the server")
let remoteHistory = try await coreB.loadHistory(chatId: chat, beforeMessageId: nil, limit: 20)
check(remoteHistory.messages.contains { $0.text == offline.last }, "load_history returns the newest server history")
let peer = try coreB.user(userId: userA)
check(peer != nil, "the peer user is cached")

// 7. Errors cross the boundary typed.
do {
    _ = try await coreA.sendText(chatId: chat, text: "   ")
    check(false, "empty text is rejected")
} catch let CoreError.Failed(category, _, _) {
    check(category == .invalidInput, "empty text is rejected as invalidInput")
}

check(sinkA.onCoreThread && sinkB2.onCoreThread, "events arrive on the inline-core thread")

// 8. Logout clears the session.
if ProcessInfo.processInfo.environment["HARNESS_LOGOUT"] == "1" {
    try await coreA.logout()
    check(coreA.status() != .connected, "logout leaves A disconnected (\(coreA.status()))")
    try? FileManager.default.removeItem(atPath: "\(workDir)/a.id")
}
try coreA.shutdown()
try coreB.shutdown()

print(failures == 0 ? "ALL PASSED" : "\(failures) FAILED")
exit(failures == 0 ? 0 : 1)
