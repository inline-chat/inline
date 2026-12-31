import SwiftUI

/// Reasoning effort as a slider with one detent per level ("Auto" first when
/// the harness has a default). The fill warms and glows as effort rises, the
/// knob is Liquid Glass on iOS 26 and swells while held, each detent ticks,
/// and a release springs the knob onto the nearest level. Codex's Persistent
/// mode is the last stop, past the scale: its own colour, and ∞ in the knob.
struct ComposeAgentEffortSlider: View {
  struct Stop: Identifiable, Equatable {
    /// `nil` is the harness's default.
    let id: String?
    let label: String
    var isPersistent = false
  }

  let stops: [Stop]
  let selection: String?
  let select: (String?) -> Void

  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  /// The knob's place in stops while a finger holds it, fractional.
  @State private var dragPosition: CGFloat?
  /// The level picked last, shown until the model reports it.
  @State private var pending: Int?
  @State private var tick = 0
  @State private var shimmer = false

  private let knobSize: CGFloat = 30
  private let trackHeight: CGFloat = 8

  private var selectedIndex: Int {
    stops.firstIndex { $0.id == selection } ?? 0
  }

  private var restingIndex: Int {
    pending ?? selectedIndex
  }

  /// The highest level of effort; Persistent mode comes after it.
  private var topIndex: Int {
    (stops.lastIndex { !$0.isPersistent } ?? 0)
  }

  /// How far along effort is, 0 to 1, for the warmth of the fill.
  private func fraction(_ position: CGFloat) -> CGFloat {
    topIndex > 0 ? min(1, position / CGFloat(topIndex)) : 0
  }

  private func isPersistent(at position: CGFloat) -> Bool {
    let index = Int(position.rounded())
    return stops.indices.contains(index) && stops[index].isPersistent
  }

  var body: some View {
    VStack(spacing: 8) {
      GeometryReader { proxy in
        track(width: proxy.size.width)
      }
      .frame(height: knobSize + 6)
      labels
    }
    .sensoryFeedback(.selection, trigger: tick)
    // A soft knock on grab and on release.
    .sensoryFeedback(.impact(flexibility: .soft, intensity: 0.7), trigger: dragPosition != nil)
    .onChange(of: selection) { _, _ in pending = nil }
    // A pick the model never takes falls back to what it reports.
    .task(id: pending) {
      guard pending != nil else { return }
      try? await Task.sleep(for: .seconds(3))
      if !Task.isCancelled { withAnimation(.spring(response: 0.34, dampingFraction: 0.72)) { pending = nil } }
    }
    .accessibilityElement(children: .ignore)
    .accessibilityLabel("Reasoning")
    .accessibilityValue(stops.indices.contains(restingIndex) ? stops[restingIndex].label : "")
    .accessibilityAdjustableAction { direction in
      switch direction {
        case .increment: commit(min(restingIndex + 1, stops.count - 1), ticks: true)
        case .decrement: commit(max(restingIndex - 1, 0), ticks: true)
        @unknown default: break
      }
    }
  }

  // MARK: Track

  private func track(width: CGFloat) -> some View {
    let usable = max(1, width - knobSize)
    let step = stops.count > 1 ? usable / CGFloat(stops.count - 1) : 0
    let position = dragPosition ?? CGFloat(restingIndex)
    let x = knobSize / 2 + position * step
    let warmth = fraction(position)
    let persistent = isPersistent(at: position)
    let holding = dragPosition != nil
    // Where the scale's gradient ends, so a level keeps its colour whether or
    // not Persistent mode follows it.
    let scaleWidth = topIndex == stops.count - 1 ? width : knobSize / 2 + CGFloat(topIndex) * step

    return ZStack(alignment: .leading) {
      Capsule()
        .fill(Color(.tertiarySystemFill))
        .frame(height: trackHeight)

      // The fill ends at the knob; its gradient is stretched to the whole
      // track, so a level keeps its colour wherever the knob stops.
      let fillWidth = max(trackHeight, x)
      Capsule()
        .fill(LinearGradient(
          colors: persistent ? Self.persistentPalette : Self.palette,
          startPoint: .leading,
          endPoint: UnitPoint(x: persistent ? 1 : scaleWidth / fillWidth, y: 0.5)
        ))
        .overlay(alignment: .leading) {
          if warmth >= 0.999, !reduceMotion {
            // At the top level, light runs along the fill.
            LinearGradient(colors: [.clear, .white.opacity(0.55), .clear], startPoint: .leading, endPoint: .trailing)
              .frame(width: 60)
              .offset(x: shimmer ? fillWidth : -60)
              .animation(.linear(duration: 1.6).repeatForever(autoreverses: false), value: shimmer)
              .onAppear { shimmer = true }
              .onDisappear { shimmer = false }
          }
        }
        .clipShape(Capsule())
        .frame(width: fillWidth, height: trackHeight)
        .shadow(
          color: (persistent ? Color.indigo : Self.color(at: warmth)).opacity(0.55 * warmth),
          radius: 2 + 6 * warmth
        )

      ForEach(stops.indices, id: \.self) { index in
        Circle()
          .fill(CGFloat(index) <= position + 0.01 ? Color.white.opacity(0.9) : Color(.systemGray3))
          .frame(width: 4, height: 4)
          .offset(x: knobSize / 2 + CGFloat(index) * step - 2)
      }

      knob
        .overlay {
          if persistent {
            Image(systemName: "infinity")
              .font(.system(size: 13, weight: .bold))
              .foregroundStyle(.indigo)
              .transition(.scale(scale: 0.5).combined(with: .opacity))
          }
        }
        .animation(.easeOut(duration: 0.15), value: persistent)
        .scaleEffect(holding ? 1.18 : 1)
        .offset(x: x - knobSize / 2)
        .animation(.spring(response: 0.28, dampingFraction: 0.7), value: holding)
    }
    .frame(height: knobSize + 6)
    .contentShape(Rectangle())
    .gesture(
      DragGesture(minimumDistance: 0)
        .onChanged { value in
          let raw = (value.location.x - knobSize / 2) / max(step, 1)
          let clamped = min(max(raw, 0), CGFloat(stops.count - 1))
          let nearest = Int(clamped.rounded())
          let previous = dragPosition.map { Int($0.rounded()) } ?? restingIndex
          if previous != nearest { tick += 1 }
          dragPosition = clamped
        }
        .onEnded { value in
          let raw = (value.location.x - knobSize / 2) / max(step, 1)
          let nearest = Int(min(max(raw, 0), CGFloat(stops.count - 1)).rounded())
          commit(nearest, ticks: false)
        }
    )
  }

  @ViewBuilder
  private var knob: some View {
    let base = Circle().frame(width: knobSize, height: knobSize)
    if #available(iOS 26.0, *) {
      base
        .foregroundStyle(.clear)
        .glassEffect(.regular.interactive(), in: .circle)
        .shadow(color: .black.opacity(0.12), radius: 3, y: 1)
    } else {
      base
        .foregroundStyle(.white)
        .shadow(color: .black.opacity(0.18), radius: 4, y: 1.5)
        .overlay(Circle().strokeBorder(.black.opacity(0.06), lineWidth: 0.5))
    }
  }

  // MARK: Labels

  /// Every level's name under its detent when they fit; else the picked one.
  private var labels: some View {
    GeometryReader { proxy in
      let usable = max(1, proxy.size.width - knobSize)
      let step = stops.count > 1 ? usable / CGFloat(stops.count - 1) : 0
      let shown = stops.count <= 6 ? Array(stops.indices) : [restingIndex]
      ForEach(shown, id: \.self) { index in
        let picked = index == Int((dragPosition ?? CGFloat(restingIndex)).rounded())
        Text(stops[index].label)
          .font(.footnote.weight(picked ? .semibold : .regular))
          .foregroundStyle(picked ? (stops[index].isPersistent ? Color.indigo : .primary) : .secondary)
          .lineLimit(1)
          .fixedSize()
          .frame(width: max(step, 44))
          .position(x: labelX(index, step: step, width: proxy.size.width), y: 9)
          .contentShape(Rectangle())
          .onTapGesture { commit(index, ticks: true) }
      }
    }
    .frame(height: 18)
    .animation(.easeOut(duration: 0.15), value: restingIndex)
  }

  /// Centered under the detent, kept inside the row at both ends.
  private func labelX(_ index: Int, step: CGFloat, width: CGFloat) -> CGFloat {
    let center = knobSize / 2 + CGFloat(index) * step
    let font = UIFont.preferredFont(forTextStyle: .footnote)
    let text = (stops[index].label as NSString).size(withAttributes: [.font: font]).width
    let half = max(step, 44, text) / 2
    return min(max(center, half - 8), width - half + 8)
  }

  // MARK: Commit

  /// A drag ticked at each detent already; a tap or VoiceOver ticks once.
  private func commit(_ index: Int, ticks: Bool) {
    guard stops.indices.contains(index) else { return }
    let changed = index != restingIndex
    withAnimation(.spring(response: 0.34, dampingFraction: 0.72)) {
      dragPosition = nil
      pending = index
    }
    if ticks, changed { tick += 1 }
    if index != selectedIndex { select(stops[index].id) }
  }

  // MARK: Colour

  private static let palette: [Color] = [
    Color(red: 0.55, green: 0.78, blue: 0.98),
    Color(red: 0.16, green: 0.6, blue: 0.96),
    Color(red: 0.5, green: 0.38, blue: 0.95),
    Color(red: 1.0, green: 0.48, blue: 0.2),
  ]

  private static let persistentPalette: [Color] = [
    Color(red: 0.19, green: 0.16, blue: 0.5),
    .indigo,
  ]

  /// The gradient's colour at `fraction`, for the glow under the fill.
  private static func color(at fraction: CGFloat) -> Color {
    let scaled = min(max(fraction, 0), 1) * CGFloat(palette.count - 1)
    return palette[min(Int(scaled.rounded()), palette.count - 1)]
  }
}
