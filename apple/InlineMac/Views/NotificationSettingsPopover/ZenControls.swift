import InlineKit
import InlineUI
import Logger
import SwiftUI

extension ZenMode {
  /// For a switch, a button or a menu item: says so when the server could not be reached.
  func set(_ on: Bool) {
    Task {
      do {
        try await setOn(on)
      } catch {
        Log.shared.error("Failed to change Zen", error: error)
        ToastCenter.shared.showError(
          on ? String(localized: "Could not turn on Zen") : String(localized: "Could not turn off Zen")
        )
      }
    }
  }
}

/// A row like the notification choices, with a switch instead of a selection.
struct NotificationSwitchRow: View {
  let systemImage: String
  let title: String
  let description: String
  let accentColor: Color
  @Binding var isOn: Bool

  var body: some View {
    HStack(spacing: 8) {
      NotificationSettingsIcon(systemImage: systemImage, isOn: isOn, color: accentColor)

      VStack(alignment: .leading, spacing: 0) {
        Text(title)
          .font(.body)
        Text(description)
          .font(.caption)
          .foregroundStyle(.tertiary)
          .padding(.top, -1)
          .fixedSize(horizontal: false, vertical: true)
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

/// The night schedule: pushes to the phone without sound, between two times.
struct NightScheduleControls: View {
  let accentColor: Color
  let onBack: () -> Void

  @ObservedObject private var settings = INUserSettings.current.notification
  @ObservedObject private var privacy = INUserSettings.current.privacy

  var body: some View {
    VStack(alignment: .leading, spacing: 4) {
      NotificationMenuBackHeader(title: String(localized: "Night schedule"), onBack: onBack)

      Divider().foregroundStyle(.tertiary)

      NotificationSwitchRow(
        systemImage: "moon.fill",
        title: String(localized: "Silent at night"),
        description: String(localized: "Messages wait on your phone without sound. Urgent nudges still ring."),
        accentColor: accentColor,
        isOn: schedule.isEnabled
      )

      VStack(spacing: 2) {
        row("From") { NightTimePicker(title: String(localized: "From"), minute: schedule.startMinute) }
        row("To") { NightTimePicker(title: String(localized: "To"), minute: schedule.endMinute) }
        row("Time Zone") {
          Text(timeZone)
            .foregroundStyle(.secondary)
            .lineLimit(1)
        }
      }
      .padding(.leading, 42)
      .padding(.trailing, 4)
      .disabled(!schedule.wrappedValue.isEnabled)
    }
  }

  private var schedule: Binding<NightSchedule> {
    Binding(get: { settings.nightSchedule ?? .suggested }, set: { settings.nightSchedule = $0 })
  }

  private var timeZone: String {
    guard let picked = privacy.manualTimeZone else { return TimeZone.autoupdatingCurrent.pickerTitle }
    return String(localized: "\(picked.pickerTitle), picked by you", comment: "A time zone the user chose by hand")
  }

  private func row(_ title: LocalizedStringKey, @ViewBuilder value: () -> some View) -> some View {
    HStack {
      Text(title)
      Spacer(minLength: 8)
      value()
    }
    .frame(height: 26)
  }
}

private struct NightTimePicker: View {
  let title: String
  @Binding var minute: Int

  var body: some View {
    Picker(title, selection: $minute) {
      ForEach(NightSchedule.choices(including: minute), id: \.self) { choice in
        Text(NightSchedule.text(choice)).tag(choice)
      }
    }
    .labelsHidden()
    .pickerStyle(.menu)
    .controlSize(.small)
    .fixedSize()
  }
}
