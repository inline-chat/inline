import RealtimeTestSupport
@testable import RealtimeV2
import Testing

/// What the device says, from the event to the connection.
@Suite("The device and the connection")
struct SessionDeviceTests {
  @Test("the connection closes before the machine sleeps, and is back after it")
  func sleeps() async throws {
    try await TestRealtime.run(TestRealtime(.v3)) { test in
      await test.realtime.deviceChanged(.willSleep)
      #expect(await test.isOffline())
      await test.realtime.deviceChanged(.didWake)
      #expect(await test.isOnline())
      #expect(await test.server.starts == 2)
    }
  }

  @Test("an app that is used again connects, even if nobody said that the machine woke")
  func missedWake() async throws {
    try await TestRealtime.run(TestRealtime(.v3)) { test in
      await test.realtime.deviceChanged(.willSleep)
      #expect(await test.isOffline())
      await test.realtime.deviceChanged(.activated)
      #expect(await test.isOnline())
    }
  }

  @Test("time granted in the background keeps the connection, and its end closes it")
  func shortAbsence() async throws {
    try await TestRealtime.run(TestRealtime(.v3)) { test in
      await test.realtime.deviceChanged(.retained(true))
      await test.realtime.deviceChanged(.foreground(false))
      _ = try await test.realtime.callRpcDirect(method: .getMe, input: .getMe(.init()))
      #expect(await test.server.starts == 1)
      await test.realtime.deviceChanged(.retained(false))
      #expect(await test.isOffline())
      await test.realtime.deviceChanged(.foreground(true))
      #expect(await test.isOnline())
    }
  }

  @Test("another route is another connection; no network is none")
  func network() async throws {
    try await TestRealtime.run(TestRealtime(.v3)) { test in
      await test.realtime.deviceChanged(.network(isAvailable: true, routeChanged: true))
      #expect(await eventually { await test.server.starts == 2 })
      #expect(await test.isOnline())
      await test.realtime.deviceChanged(.network(isAvailable: false, routeChanged: false))
      #expect(await test.isOffline())
      await test.realtime.deviceChanged(.network(isAvailable: true, routeChanged: false))
      #expect(await test.isOnline())
      #expect(await test.server.starts == 3)
    }
  }

  @Test("launched in the background, it connects only for what needs it")
  func backgroundLaunch() async throws {
    try await TestRealtime.run(TestRealtime(.v3, isReachable: false), online: false) { test in
      await test.realtime.deviceChanged(.foreground(false))
      await test.server.setReachable(true)
      await test.realtime.deviceChanged(.network(isAvailable: true, routeChanged: true))
      try await Task.sleep(for: .milliseconds(50))
      #expect(await test.realtime.session?.isOnline != true)
      await test.realtime.setSendRetention(true)
      #expect(await test.isOnline())
    }
  }
}
