import InlineKit
import InlineProtocol
import SwiftUI

/// One look and feel for Grid rooms on Mac and iPhone. Rooms are glass objects
/// that give a little under a tap, and faces spring into a room and drift out,
/// flying between rooms when you switch.
public enum GridMotion {
  /// Faces moving between rooms and rooms reshaping: snappy, a touch of bounce.
  public static let move = Animation.spring(response: 0.24, dampingFraction: 0.74)
  /// Rooms and faces arriving.
  public static let appear = Animation.spring(response: 0.42, dampingFraction: 0.62)
  /// Leaving is quick and quiet.
  public static let disappear = Animation.easeOut(duration: 0.16)
  /// Pressing down follows the finger; letting go springs back past rest.
  public static let press = Animation.spring(response: 0.18, dampingFraction: 0.82)
  public static let release = Animation.spring(response: 0.34, dampingFraction: 0.48)
}

public extension AnyTransition {
  /// A face pops in with a small bounce and leaves with the slightest shrink.
  /// One coming from another room stays whole and travels over instead.
  static func gridFace(isTravelling: Bool = false) -> AnyTransition {
    .asymmetric(
      insertion: isTravelling ? .identity : .scale(scale: 0.6).combined(with: .opacity).animation(GridMotion.appear),
      removal: .scale(scale: 0.86).combined(with: .opacity).animation(GridMotion.disappear)
    )
  }

  /// A room pops in, unless it is made for someone coming from another room:
  /// then it is simply there, so their face stays whole on the way in.
  static func gridRoom(isReceiving: Bool = false) -> AnyTransition {
    .asymmetric(
      insertion: isReceiving ? .identity : .scale(scale: 0.72).combined(with: .opacity).animation(GridMotion.appear),
      removal: .scale(scale: 0.9).combined(with: .opacity).animation(GridMotion.disappear)
    )
  }
}

public extension InlineProtocol.Grid {
  /// Who is in which room. Animating on it moves faces between rooms together.
  var gridLayoutKey: [[Int64]] {
    rooms.map { [$0.id] + $0.avatars.map(\.user.id) }
  }
}

/// Remembers who was in which room, to tell someone changing rooms from
/// someone arriving.
@MainActor
public final class GridFaceTravel {
  private var spaceID: Int64?
  private var layoutKey: [[Int64]] = []
  private var roomOfUser: [Int64: Int64] = [:]
  private var travelling = Set<Int64>()

  public init() {}

  /// The people whose face changed rooms in the latest layout; someone under
  /// "+N" had no face to bring. `slots` is how many faces a room shows. Asking
  /// again with the same layout gives the same answer.
  public func travellers(in grid: InlineProtocol.Grid, slots: Int) -> Set<Int64> {
    let key = grid.gridLayoutKey
    if spaceID == grid.spaceID, layoutKey == key { return travelling }
    var rooms: [Int64: Int64] = [:]
    for room in grid.rooms {
      for avatar in GridRoomFaces.visible(room.avatars, slots: slots) { rooms[avatar.user.id] = room.id }
    }
    let previous = spaceID == grid.spaceID ? roomOfUser : [:]
    travelling = Set(rooms.keys.filter { previous[$0] != nil && previous[$0] != rooms[$0] })
    spaceID = grid.spaceID
    layoutKey = key
    roomOfUser = rooms
    return travelling
  }
}

/// Which faces a room shows. A full room keeps its size: the last slot turns
/// into "+N", and your own face always stays in view.
public enum GridRoomFaces {
  public static func visible(_ avatars: [GridAvatar], slots: Int) -> [GridAvatar] {
    guard avatars.count > slots, slots > 1 else { return avatars }
    var shown = Array(avatars.prefix(slots - 1))
    if !shown.contains(where: \.ownedByCurrentSession), let you = avatars.first(where: \.ownedByCurrentSession) {
      shown[shown.count - 1] = you
    }
    return shown
  }
}

public enum GridRoomShape {
  public static let cornerRadius: CGFloat = 18

  public static var shape: RoundedRectangle {
    RoundedRectangle(cornerRadius: cornerRadius, style: .continuous)
  }
}

/// Squishes on press and springs back on release, like pressing a soft object.
public struct GridPressStyle: ButtonStyle {
  let pressedScale: CGFloat

  public init(pressedScale: CGFloat = 0.94) {
    self.pressedScale = pressedScale
  }

  public func makeBody(configuration: Configuration) -> some View {
    configuration.label.modifier(GridPressLook(isPressed: configuration.isPressed, scale: pressedScale))
  }
}

private struct GridPressLook: ViewModifier {
  let isPressed: Bool
  let scale: CGFloat

  func body(content: Content) -> some View {
    content
      .scaleEffect(isPressed ? scale : 1)
      .brightness(isPressed ? -0.03 : 0)
      .animation(isPressed ? GridMotion.press : GridMotion.release, value: isPressed)
  }
}

/// The button that joins a room lies over it instead of wrapping it. The room
/// is then the same view before and after it becomes yours, so its faces hold
/// still and only yours moves; swapping views made everyone fade out and back.
private struct GridRoomButton<Target: View>: ViewModifier {
  let label: String
  let action: (() -> Void)?
  let target: Target
  @State private var isPressed = false

  private struct Style: ButtonStyle {
    @Binding var isPressed: Bool

    func makeBody(configuration: Configuration) -> some View {
      configuration.label.onChange(of: configuration.isPressed) { _, pressed in isPressed = pressed }
    }
  }

  func body(content: Content) -> some View {
    content
      .modifier(GridPressLook(isPressed: isPressed && action != nil, scale: 0.94))
      .overlay {
        if let action {
          Button(action: action) {
            target
              .frame(maxWidth: .infinity, maxHeight: .infinity)
              .contentShape(GridRoomShape.shape)
          }
          .buttonStyle(Style(isPressed: $isPressed))
          .accessibilityLabel(label)
          .transition(.identity)
        }
      }
      // The button can go away before it reports the release.
      .onChange(of: action == nil) { isPressed = false }
  }
}

public extension GridRoom {
  /// Someone is on their way into this room, so it lies over the others.
  func isReceiving(_ travellers: Set<Int64>) -> Bool {
    avatars.contains { travellers.contains($0.user.id) }
  }
}

public extension View {
  /// The room surface: glass, tinted with the accent while you are in it.
  func gridRoomGlass(isCurrent: Bool, accent: Color) -> some View {
    modifier(GridRoomGlass(isCurrent: isCurrent, accent: accent))
  }

  /// A small glass capsule for a room's name, sitting on its top edge.
  func gridRoomTagGlass() -> some View {
    modifier(GridRoomTagGlass())
  }

  /// Makes the whole room a button while `action` is set. `target` is what the
  /// pointer finds over the room, such as each person's name.
  func gridRoomButton<Target: View>(
    label: String, action: (() -> Void)?, @ViewBuilder target: () -> Target = { Color.clear }
  ) -> some View {
    modifier(GridRoomButton(label: label, action: action, target: target()))
  }

  /// For controls that take the place of what was just tapped, such as your
  /// microphone and Leave after "Move here": the second half of a double tap
  /// must not open your microphone or end the call. `isActive` is for views
  /// that stay while turning into such a control.
  func gridIgnoresDoubleTap(isActive: Bool = true) -> some View {
    modifier(GridDoubleTapGuard(isActive: isActive))
  }

  /// Rises barely under the pointer; the press is where the bounce lives.
  func gridHoverLift(isActive: Bool = true) -> some View {
    modifier(GridHoverLift(isActive: isActive))
  }
}

private struct GridDoubleTapGuard: ViewModifier {
  let isActive: Bool
  @State private var isReady = false

  func body(content: Content) -> some View {
    content
      .overlay {
        if isActive, !isReady {
          // Takes the tap rather than letting it fall through to a room below.
          Color.clear
            .contentShape(Rectangle())
            .onTapGesture {}
            .accessibilityHidden(true)
        }
      }
      .task(id: isActive) {
        isReady = false
        guard isActive else { return }
        try? await Task.sleep(for: Self.interval)
        isReady = !Task.isCancelled
      }
  }

  /// How long a second tap still belongs to the first.
  private static var interval: Duration {
    #if os(macOS)
    .seconds(NSEvent.doubleClickInterval)
    #else
    .milliseconds(350)
    #endif
  }
}

private struct GridHoverLift: ViewModifier {
  let isActive: Bool
  @Environment(\.isEnabled) private var isEnabled
  @State private var isHovered = false

  func body(content: Content) -> some View {
    let isLifted = isHovered && isEnabled && isActive
    content
      .scaleEffect(isLifted ? 1.01 : 1)
      .animation(GridMotion.press, value: isLifted)
      .onHover { isHovered = $0 }
  }
}

private struct GridRoomGlass: ViewModifier {
  let isCurrent: Bool
  let accent: Color

  func body(content: Content) -> some View {
    let shape = GridRoomShape.shape
    // The glass lies behind the faces: a face inside it would be cut off at
    // the room's edge on its way to another room.
    content
      .background {
        Group {
          if #available(iOS 26.0, macOS 26.0, *) {
            Color.clear
              .glassEffect(isCurrent ? .regular.tint(accent.opacity(0.24)) : .regular, in: shape)
          } else {
            Color.clear
              .background(isCurrent ? accent.opacity(0.12) : Color.clear, in: shape)
              .background(.regularMaterial, in: shape)
          }
        }
        .overlay {
          shape.strokeBorder(isCurrent ? accent.opacity(0.5) : Color.primary.opacity(0.06), lineWidth: 1)
        }
      }
      .contentShape(shape)
    .animation(GridMotion.move, value: isCurrent)
  }
}

private struct GridRoomTagGlass: ViewModifier {
  func body(content: Content) -> some View {
    if #available(iOS 26.0, macOS 26.0, *) {
      content.glassEffect(.regular, in: Capsule())
    } else {
      content.background(.regularMaterial, in: Capsule())
    }
  }
}

/// A crossed microphone on a white disc, worn at a face's lower corner while
/// that person's microphone is off.
public struct GridMutedBadge: View {
  let diameter: CGFloat

  public init(diameter: CGFloat) {
    self.diameter = diameter
  }

  public var body: some View {
    Image(systemName: "mic.slash.fill")
      .font(.system(size: diameter * 0.48, weight: .semibold))
      .foregroundStyle(Color.black.opacity(0.6))
      .frame(width: diameter, height: diameter)
      .background(Color.white, in: Circle())
      .shadow(color: .black.opacity(0.18), radius: 1.5, y: 0.5)
      .accessibilityHidden(true)
  }
}

/// A small pulsing dot worn at the top corner of someone you can't hear yet,
/// while your voice link to the room comes up or back.
public struct GridConnectingDot: View {
  let accent: Color
  @State private var isPulsing = false
  @Environment(\.accessibilityReduceMotion) private var reduceMotion

  public init(accent: Color) {
    self.accent = accent
  }

  public var body: some View {
    Circle()
      .fill(accent)
      .frame(width: 8, height: 8)
      .scaleEffect(isPulsing ? 1.2 : 0.85)
      .opacity(isPulsing ? 1 : 0.55)
      .frame(width: 14, height: 14)
      .background(.regularMaterial, in: Circle())
      .onAppear {
        guard !reduceMotion else { return }
        withAnimation(.easeInOut(duration: 0.9).repeatForever(autoreverses: true)) {
          isPulsing = true
        }
      }
      .accessibilityLabel("Connecting")
  }
}

public extension AnyTransition {
  static var gridBadge: AnyTransition {
    .scale(scale: 0.5).combined(with: .opacity)
  }
}

public extension View {
  /// A faint second ring just outside a face's microphone ring that thickens
  /// with the speaker's voice, so the room can see who is talking.
  ///
  /// LiveKit reports levels a few times a second, so a soft spring carries
  /// the ring between reports instead of stepping.
  func gridSpeakingHalo(level: Float, maxWidth: CGFloat = 3) -> some View {
    background {
      GridSpeakingHaloRing(gap: 1, width: GridSpeakingHaloRing.width(level: level, maxWidth: maxWidth))
        .fill(Color.green.opacity(0.3), style: FillStyle(eoFill: true))
        .animation(.spring(response: 0.32, dampingFraction: 0.82), value: level)
        .allowsHitTesting(false)
        .accessibilityHidden(true)
    }
  }
}

/// A ring drawn outside the view's bounds; a width of zero draws nothing.
struct GridSpeakingHaloRing: Shape {
  var gap: CGFloat
  var width: CGFloat

  var animatableData: CGFloat {
    get { width }
    set { width = newValue }
  }

  func path(in rect: CGRect) -> SwiftUI.Path {
    guard width > 0.05 else { return SwiftUI.Path() }
    let inner = rect.insetBy(dx: -gap, dy: -gap)
    var path = SwiftUI.Path(ellipseIn: inner.insetBy(dx: -width, dy: -width))
    path.addEllipse(in: inner)
    return path
  }

  /// LiveKit levels are linear amplitude, so speech mostly sits between
  /// 0.01 and 0.3. Map them in decibels: -40 dB is a whisper, -10 dB is full.
  static func width(level: Float, maxWidth: CGFloat) -> CGFloat {
    guard level > 0.005 else { return 0 }
    let decibels = 20 * log10(Double(min(level, 1)))
    let loudness = min(max((decibels + 40) / 30, 0), 1)
    return 1 + (maxWidth - 1) * CGFloat(loudness)
  }
}
