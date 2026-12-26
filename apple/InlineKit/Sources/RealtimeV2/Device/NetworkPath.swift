import Foundation
import Network

/// Watches the device's route to the network.
final class NetworkPathMonitor: Sendable {
  private let monitor = NWPathMonitor()

  func start(report: @escaping DeviceEvent.Report) {
    // The handler runs on one serial queue.
    nonisolated(unsafe) var previous: NetworkRoute?
    nonisolated(unsafe) var isFirst = true
    monitor.pathUpdateHandler = { path in
      let route = NetworkRoute(path)
      if let event = NetworkRoute.change(from: previous, to: route, isFirst: isFirst) { report(event) }
      previous = route
      isFirst = false
    }
    monitor.start(queue: DispatchQueue(label: "RealtimeV2.NetworkPath"))
  }

  func stop() {
    monitor.cancel()
  }

  deinit {
    monitor.cancel()
  }
}

/// The parts of a path that say whether a connection still goes the way it was
/// made. A path that only became expensive or constrained is the same route.
///
/// Public path data cannot tell every replacement on the same interface (another
/// Wi-Fi network with the same gateway address); an unanswered ping finds those.
struct NetworkRoute: Equatable, Sendable {
  var interfaceTypes: Set<NWInterface.InterfaceType>
  var interfaceIndexes: Set<Int> = []
  var gateways: Set<NWEndpoint> = []
  var supportsDNS = true
  var supportsIPv4 = true
  var supportsIPv6 = true

  /// The device's event for a new path, if it says anything. `nil` is no network.
  static func change(from previous: NetworkRoute?, to route: NetworkRoute?, isFirst: Bool) -> DeviceEvent? {
    guard isFirst || route != previous else { return nil }
    return .network(isAvailable: route != nil, routeChanged: previous != nil && route != nil && !isFirst)
  }
}

extension NetworkRoute {
  /// `nil` when the path leads nowhere.
  init?(_ path: NWPath) {
    guard path.status == .satisfied else { return nil }
    let types: [NWInterface.InterfaceType] = [.other, .wifi, .cellular, .wiredEthernet, .loopback]
    let active = Set(types.filter(path.usesInterfaceType))
    self.init(
      interfaceTypes: active,
      interfaceIndexes: Set(path.availableInterfaces.lazy.filter { active.contains($0.type) }.map(\.index)),
      gateways: Set(path.gateways),
      supportsDNS: path.supportsDNS,
      supportsIPv4: path.supportsIPv4,
      supportsIPv6: path.supportsIPv6
    )
  }
}
