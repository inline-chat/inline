import InlineKit
import SwiftUI

/// Zen and quiet hours, at the top of the bell menu.
struct QuietControls: View {
  let accentColor: Color

  /// The hours live here; the monitor only announces when quiet starts and ends.
  @ObservedObject private var settings = INUserSettings.current.notification
  @ObservedObject private var quiet = QuietMonitor.shared
  @ObservedObject private var zen = ZenKeeper.shared

  var body: some View {
    VStack(alignment: .leading, spacing: 1) {
      QuietSwitchRow(
        systemImage: "apple.meditate",
        title: String(localized: "Zen"),
        description: zenDescription,
        accentColor: accentColor,
        isOn: Binding(get: { quiet.state.reason == .zen }, set: { zen.setOn($0) })
      )

      QuietSwitchRow(
        systemImage: "moon.fill",
        title: String(localized: "Quiet at night"),
        description: quiet.nightDescription,
        accentColor: accentColor,
        isOn: Binding(get: { quiet.hours.isEnabled }, set: { quiet.setNightsEnabled($0) })
      )

      if quiet.hours.isEnabled {
        HStack(spacing: 6) {
          QuietHourPicker(
            title: String(localized: "Quiet from"),
            minute: Binding(get: { quiet.hours.startMinute }, set: { quiet.setNightHours(startMinute: $0) })
          )
          Text("to")
            .foregroundStyle(.secondary)
          QuietHourPicker(
            title: String(localized: "Quiet until"),
            minute: Binding(get: { quiet.hours.endMinute }, set: { quiet.setNightHours(endMinute: $0) })
          )
        }
        .padding(.leading, 42)
        .padding(.bottom, 4)
      }
    }
  }

  private var zenDescription: String {
    guard quiet.state.reason == .zen else { return String(localized: "Quiet until you step away") }
    guard let startedAt = zen.startedAt else { return String(localized: "On from another Mac") }
    return String(localized: "On since \(startedAt.formatted(date: .omitted, time: .shortened))")
  }
}

/// A row like the notification choices below it, with a switch instead of a selection.
private struct QuietSwitchRow: View {
  let systemImage: String
  let title: String
  let description: String
  let accentColor: Color
  @Binding var isOn: Bool

  var body: some View {
    HStack(spacing: 8) {
      NotificationSettingsIcon(
        systemImage: systemImage,
        isOn: isOn,
        color: accentColor
      )

      VStack(alignment: .leading, spacing: 0) {
        Text(title)
          .font(.body)
        Text(description)
          .font(.caption)
          .foregroundStyle(.tertiary)
          .padding(.top, -1)
          .lineLimit(1)
      }

      Spacer(minLength: 8)

      Toggle(title, isOn: $isOn)
        .toggleStyle(.switch)
        .controlSize(.small)
        .labelsHidden()
        .tint(accentColor)
    }
    .padding(4)
    .contentShape(Rectangle())
    .onTapGesture { isOn.toggle() }
    .animation(.easeOut(duration: 0.08), value: isOn)
    .accessibilityElement(children: .combine)
  }
}

private struct QuietHourPicker: View {
  let title: String
  @Binding var minute: Int

  var body: some View {
    Picker(title, selection: $minute) {
      ForEach(QuietHourFormat.choices(including: minute), id: \.self) { choice in
        Text(QuietHourFormat.text(choice)).tag(choice)
      }
    }
    .labelsHidden()
    .pickerStyle(.menu)
    .controlSize(.small)
    .fixedSize()
  }

}
