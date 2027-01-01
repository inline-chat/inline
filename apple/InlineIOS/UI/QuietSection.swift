import InlineKit
import SwiftUI

/// Zen while a Mac has it on, and the quiet hours, at the top of the bell menu.
struct QuietSection: View {
  /// The hours live here; the monitor only announces when quiet starts and ends.
  @ObservedObject private var settings = INUserSettings.current.notification
  @ObservedObject private var quiet = QuietMonitor.shared

  var body: some View {
    Section {
      // Only a Mac can start Zen: the phone can't tell when its owner leaves the desk.
      if quiet.state.reason == .zen {
        QuietSwitchRow(
          systemImage: "apple.meditate",
          title: "Zen",
          description: String(localized: "On from your Mac"),
          isOn: Binding(get: { quiet.state.reason == .zen }, set: { if !$0 { quiet.end() } })
        )
      }

      VStack(alignment: .leading, spacing: 8) {
        QuietSwitchRow(
          systemImage: "moon.fill",
          title: "Quiet at night",
          description: quiet.nightDescription,
          isOn: Binding(get: { quiet.hours.isEnabled }, set: { quiet.setNightsEnabled($0) })
        )

        if quiet.hours.isEnabled {
          HStack(spacing: 4) {
            QuietHourPicker(
              title: "Quiet from",
              minute: Binding(get: { quiet.hours.startMinute }, set: { quiet.setNightHours(startMinute: $0) })
            )
            Text("to")
              .foregroundStyle(.secondary)
            QuietHourPicker(
              title: "Quiet until",
              minute: Binding(get: { quiet.hours.endMinute }, set: { quiet.setNightHours(endMinute: $0) })
            )
          }
          .font(.subheadline)
          .padding(.leading, 36)
        }
      }
    }
    .animation(.easeOut(duration: 0.2), value: quiet.state.reason)
  }
}

private struct QuietSwitchRow: View {
  let systemImage: String
  let title: LocalizedStringResource
  let description: String
  @Binding var isOn: Bool

  var body: some View {
    Toggle(isOn: $isOn) {
      HStack(spacing: 12) {
        NotificationSettingsIcon(systemImage: systemImage, isOn: isOn)

        VStack(alignment: .leading, spacing: 2) {
          Text(title)
            .font(.body)
            .fontWeight(.medium)
          Text(description)
            .font(.caption)
            .foregroundStyle(.secondary)
        }
      }
    }
    .tint(Color(ThemeManager.shared.selected.accent))
  }
}

private struct QuietHourPicker: View {
  let title: LocalizedStringResource
  @Binding var minute: Int

  var body: some View {
    Picker(selection: $minute) {
      ForEach(QuietHourFormat.choices(including: minute), id: \.self) { choice in
        Text(QuietHourFormat.text(choice)).tag(choice)
      }
    } label: {
      Text(title)
    }
    .labelsHidden()
    .pickerStyle(.menu)
    .tint(.primary)
    .fixedSize()
  }
}
