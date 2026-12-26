import Foundation
import InlineProtocol
import Network
import Testing

@testable import RealtimeV2

@Suite("Network route")
struct NetworkRouteTests {
  private let wifi = NetworkRoute(interfaceTypes: [.wifi], interfaceIndexes: [4])
  private let cellular = NetworkRoute(interfaceTypes: [.cellular], interfaceIndexes: [9])

  @Test("the first look says whether there is a network, and is no change of route")
  func first() {
    #expect(NetworkRoute.change(from: nil, to: wifi, isFirst: true) == .network(isAvailable: true, routeChanged: false))
    #expect(NetworkRoute.change(from: nil, to: nil, isFirst: true) == .network(isAvailable: false, routeChanged: false))
  }

  @Test("the same route again says nothing")
  func same() {
    #expect(NetworkRoute.change(from: wifi, to: wifi, isFirst: false) == nil)
    #expect(NetworkRoute.change(from: nil, to: nil, isFirst: false) == nil)
  }

  @Test("another interface, another gateway or lost addresses are another route")
  func changed() {
    var otherGateway = wifi
    otherGateway.gateways = [.hostPort(host: "10.0.0.1", port: 0)]
    var noIPv6 = wifi
    noIPv6.supportsIPv6 = false
    for route in [cellular, otherGateway, noIPv6] {
      #expect(NetworkRoute.change(from: wifi, to: route, isFirst: false) == .network(isAvailable: true, routeChanged: true))
    }
  }

  @Test("losing the network and getting it back are not changes of route: the connection went with it")
  func lost() {
    #expect(NetworkRoute.change(from: wifi, to: nil, isFirst: false) == .network(isAvailable: false, routeChanged: false))
    #expect(NetworkRoute.change(from: nil, to: cellular, isFirst: false) == .network(isAvailable: true, routeChanged: false))
  }
}

@Suite("Read-only methods")
struct ReadOnlyMethodTests {
  @Test("a method that sounds like a question is one, or is listed here as a change")
  func names() {
    let questions = ["get", "list", "search", "check", "resolve", "reveal"]
    let changes: Set<InlineProtocol.Method> = []
    let missed = InlineProtocol.Method.allCases.filter { method in
      questions.contains { "\(method)".hasPrefix($0) } && !method.isReadOnly && !changes.contains(method)
    }
    #expect(missed.map { "\($0)" } == [])
    let odd = InlineProtocol.Method.allCases.filter { method in
      method.isReadOnly && !questions.contains { "\(method)".hasPrefix($0) }
    }
    #expect(odd.map { "\($0)" } == [])
  }
}

#if os(iOS)
import UIKit

/// `swift test` runs on a Mac, so these need a simulator.
@MainActor
@Suite("Leaving the app")
struct AppLifecycleTests {
  @MainActor
  private final class Phone {
    let center = NotificationCenter()
    var isInFront = true
    var allowsBackground = true
    private(set) var tasks = 0
    private(set) var ended = 0
    private(set) var expire: (@MainActor () -> Void)?
    private let events = AsyncStream.makeStream(of: DeviceEvent.self)
    private lazy var lifecycle = AppLifecycle(
      center: center,
      isInFront: { [unowned self] in isInFront },
      makeLease: { [unowned self] duration, expired in
        BackgroundLease(duration, expired: expired, beginTask: { expiration in
          guard self.allowsBackground else { return .invalid }
          self.tasks += 1
          self.expire = expiration
          return UIBackgroundTaskIdentifier(rawValue: self.tasks)
        }, endTask: { _ in self.ended += 1 })
      }
    )

    func start() { lifecycle.start { [events] in events.continuation.yield($0) } }

    func post(_ name: Notification.Name) { center.post(name: name, object: nil) }

    func leave() {
      isInFront = false
      post(UIApplication.willResignActiveNotification)
      post(UIApplication.didEnterBackgroundNotification)
    }

    func comeBack() {
      isInFront = true
      post(UIApplication.didBecomeActiveNotification)
    }

    func seen() async -> [DeviceEvent] {
      events.continuation.finish()
      var all: [DeviceEvent] = []
      for await event in events.stream { all.append(event) }
      return all
    }
  }

  @Test("a quick trip to another app keeps the connection")
  func quickTrip() async {
    let phone = Phone()
    phone.start()
    phone.leave()
    phone.comeBack()
    #expect(phone.ended == 1)
    #expect(await phone.seen() == [.foreground(true), .retained(true), .foreground(false), .foreground(true), .retained(false)])
  }

  @Test("when the time is up the connection may go")
  func expires() async {
    let phone = Phone()
    phone.start()
    phone.leave()
    phone.expire?()
    #expect(phone.ended == 1)
    #expect(await phone.seen() == [.foreground(true), .retained(true), .foreground(false), .retained(false)])
  }

  @Test("coming back wins when the time is up at the same moment")
  func expiresWhileReturning() async {
    let phone = Phone()
    phone.start()
    phone.leave()
    phone.isInFront = true
    phone.expire?()
    phone.comeBack()
    #expect(await phone.seen() == [.foreground(true), .retained(true), .foreground(false), .foreground(true), .retained(false)])
  }

  @Test("without background time the connection goes at once")
  func refused() async {
    let phone = Phone()
    phone.allowsBackground = false
    phone.start()
    phone.leave()
    #expect(await phone.seen() == [.foreground(true), .foreground(false)])
  }

  @Test("a glance at Control Center is not leaving")
  func glance() async {
    let phone = Phone()
    phone.start()
    phone.post(UIApplication.willResignActiveNotification)
    phone.comeBack()
    #expect((phone.tasks, phone.ended) == (1, 1))
    #expect(await phone.seen() == [.foreground(true)])
  }
}
#endif
