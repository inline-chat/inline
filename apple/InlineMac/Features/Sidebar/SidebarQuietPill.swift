import InlineKit
import SwiftUI

/// Says that it is quiet, and until when, for as long as it is. End stops Zen, or tonight's quiet hours.
struct SidebarQuietPill: View {
  let state: QuietState
  let onEnd: () -> Void

  var body: some View {
    HStack(spacing: 7) {
      Image(systemName: state.reason == .night ? "moon.fill" : "apple.meditate")
        .font(.system(size: 13, weight: .medium))
        .foregroundStyle(.secondary)
      title
        .font(.system(size: 13, weight: .medium))
        .lineLimit(1)
      Spacer(minLength: 4)
      Button(action: onEnd) {
        Text("End", comment: "Button that ends Zen or tonight's quiet hours")
          .font(.system(size: 12, weight: .medium))
          .padding(.horizontal, 9)
          .frame(height: 20)
          .background(Capsule().fill(Color.primary.opacity(0.1)))
          .contentShape(Capsule())
      }
      .buttonStyle(.plain)
      .accessibilityLabel(
        state.reason == .night ? Text("End quiet hours for tonight") : Text("End Zen")
      )
    }
    .padding(.leading, 10)
    .padding(.trailing, 6)
    .padding(.vertical, 6)
    .modifier(SidebarPillSurface())
  }

  private var title: Text {
    if state.reason == .night {
      let end = (state.changesAt ?? Date()).formatted(date: .omitted, time: .shortened)
      return Text("Night") + Text(verbatim: " ") + Text("until \(end)").foregroundStyle(.secondary)
    }
    return Text("Zen") + Text(verbatim: " ") + Text("until you leave").foregroundStyle(.secondary)
  }
}
