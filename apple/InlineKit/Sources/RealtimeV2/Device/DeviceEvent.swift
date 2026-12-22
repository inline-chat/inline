/// What the device tells the connection.
enum DeviceEvent: Equatable, Sendable {
  /// The app came to the front, or left it.
  case foreground(Bool)
  /// The system gave time to stay connected in the background, or took it back.
  case retained(Bool)
  /// The app was brought forward on a Mac, where it is never in the background.
  case activated
  case willSleep
  case didWake
  case network(isAvailable: Bool, routeChanged: Bool)

  typealias Report = @Sendable (DeviceEvent) -> Void
}
