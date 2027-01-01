import InlineKit
import SwiftUI

/// Says that Zen is on for as long as it is, with the way out.
struct SidebarZenPill: View {
  let onEnd: () -> Void

  var body: some View {
    HStack(spacing: 7) {
      Image(systemName: "apple.meditate")
        .font(.system(size: 13, weight: .medium))
        .foregroundStyle(Color(nsColor: Theme.accentColor))
      Text("Zen")
        .font(.system(size: 13, weight: .medium))
      Spacer(minLength: 4)
      Button(action: onEnd) {
        Text("End", comment: "Button that ends Zen")
          .font(.system(size: 12, weight: .medium))
          .padding(.horizontal, 9)
          .frame(height: 20)
          .background(Capsule().fill(Color.primary.opacity(0.1)))
          .contentShape(Capsule())
      }
      .buttonStyle(.plain)
      .accessibilityLabel("End Zen")
    }
    .padding(.leading, 10)
    .padding(.trailing, 6)
    .padding(.vertical, 6)
    .modifier(SidebarPillSurface())
  }
}
