// Cost of one RPC round trip through three host shapes, with the network
// replaced by an in-process echo so only the architecture is measured.
//
//  direct: a pure state machine called inline (the sans-IO core itself).
//  loop:   the sans-IO core owned by one task, commands in over an
//          AsyncStream, results back through a continuation (a "dumb loop").
//  actors: today's RealtimeV2 shape: caller -> Realtime actor -> Transactions
//          actor -> AsyncStream -> ProtocolSession actor -> Transport actor ->
//          socket task, and back through two forwarding streams.
//
// swiftc -O hops.swift -o hops && ./hops

import Foundation

struct Core {
    var nextId: UInt64 = 1
    var pending: [UInt64: Int] = [:]
    mutating func call(_ value: Int) -> UInt64 {
        let id = nextId
        nextId += 1
        pending[id] = value
        return id
    }
    mutating func result(_ id: UInt64) -> Int? { pending.removeValue(forKey: id) }
}

func now() -> UInt64 { DispatchTime.now().uptimeNanoseconds }

// MARK: direct

func benchDirect(_ n: Int) -> Double {
    var core = Core()
    var sum = 0
    let start = now()
    for i in 0..<n {
        let id = core.call(i)
        sum &+= core.result(id) ?? 0
    }
    let elapsed = now() - start
    precondition(sum != 42)
    return Double(elapsed) / Double(n)
}

// MARK: loop host

enum Command { case call(Int, CheckedContinuation<Int, Never>) ; case frame(UInt64) }

final class LoopHost: @unchecked Sendable {
    let commands: AsyncStream<Command>
    let input: AsyncStream<Command>.Continuation
    init() {
        (commands, input) = AsyncStream.makeStream(of: Command.self)
        let commands = self.commands
        let input = self.input
        Task.detached {
            var core = Core()
            var waiters: [UInt64: CheckedContinuation<Int, Never>] = [:]
            for await command in commands {
                switch command {
                case let .call(value, continuation):
                    let id = core.call(value)
                    waiters[id] = continuation
                    // "socket": the echo arrives as another input.
                    input.yield(.frame(id))
                case let .frame(id):
                    if let value = core.result(id), let waiter = waiters.removeValue(forKey: id) {
                        waiter.resume(returning: value)
                    }
                }
            }
        }
    }
    func call(_ value: Int) async -> Int {
        await withCheckedContinuation { input.yield(.call(value, $0)) }
    }
}

// MARK: actor pipeline

actor Socket {
    let events: AsyncStream<UInt64>.Continuation
    init(events: AsyncStream<UInt64>.Continuation) { self.events = events }
    func send(_ id: UInt64) { events.yield(id) }
}

actor Transport {
    let socket: Socket
    let out: AsyncStream<UInt64>.Continuation
    init(socket: Socket, out: AsyncStream<UInt64>.Continuation) { self.socket = socket; self.out = out }
    func send(_ id: UInt64) async { await socket.send(id) }
    func received(_ id: UInt64) { out.yield(id) }
}

actor ProtocolSession {
    let transport: Transport
    var core = Core()
    var waiters: [UInt64: CheckedContinuation<Int, Never>] = [:]
    init(transport: Transport) { self.transport = transport }
    func send(_ value: Int) async -> Int {
        let id = core.call(value)
        return await withCheckedContinuation { continuation in
            waiters[id] = continuation
            Task { await transport.send(id) }
        }
    }
    func received(_ id: UInt64) {
        if let value = core.result(id), let waiter = waiters.removeValue(forKey: id) {
            waiter.resume(returning: value)
        }
    }
}

actor Transactions {
    let queue: AsyncStream<(Int, CheckedContinuation<Int, Never>)>.Continuation
    init(queue: AsyncStream<(Int, CheckedContinuation<Int, Never>)>.Continuation) { self.queue = queue }
    func enqueue(_ value: Int, _ continuation: CheckedContinuation<Int, Never>) { queue.yield((value, continuation)) }
}

actor Realtime {
    let transactions: Transactions
    init(transactions: Transactions) { self.transactions = transactions }
    func send(_ value: Int) async -> Int {
        await withCheckedContinuation { continuation in
            Task { await transactions.enqueue(value, continuation) }
        }
    }
}

func makeActors() -> Realtime {
    let (socketEvents, socketIn) = AsyncStream.makeStream(of: UInt64.self)
    let (transportEvents, transportOut) = AsyncStream.makeStream(of: UInt64.self)
    let (queue, queueIn) = AsyncStream.makeStream(of: (Int, CheckedContinuation<Int, Never>).self)
    let socket = Socket(events: socketIn)
    let transport = Transport(socket: socket, out: transportOut)
    let session = ProtocolSession(transport: transport)
    let transactions = Transactions(queue: queueIn)
    let realtime = Realtime(transactions: transactions)
    // socket receive task -> transport
    Task.detached { for await id in socketEvents { await transport.received(id) } }
    // transport events -> session listener
    Task.detached { for await id in transportEvents { await session.received(id) } }
    // transactions listener -> session.send -> resume caller
    Task.detached {
        for await (value, continuation) in queue {
            Task { continuation.resume(returning: await session.send(value)) }
        }
    }
    return realtime
}

// MARK: runner

func measure(_ name: String, n: Int, concurrency: Int, _ body: @escaping @Sendable (Int) async -> Int) async {
    // warm up
    for i in 0..<1_000 { _ = await body(i) }
    let start = now()
    await withTaskGroup(of: Void.self) { group in
        for worker in 0..<concurrency {
            group.addTask {
                var i = worker
                while i < n { _ = await body(i); i += concurrency }
            }
        }
    }
    let elapsed = Double(now() - start)
    let perCall = elapsed / Double(n)
    print(String(format: "%-8@ c=%-3d %9.0f ns/call  %10.0f calls/s", name as NSString, concurrency, perCall, 1e9 / perCall))
}

let n = 200_000
print(String(format: "direct   c=1   %9.1f ns/call", benchDirect(2_000_000)))
let loop = LoopHost()
let actors = makeActors()
for concurrency in [1, 64] {
    await measure("loop", n: n, concurrency: concurrency) { await loop.call($0) }
    await measure("actors", n: n, concurrency: concurrency) { await actors.send($0) }
}
