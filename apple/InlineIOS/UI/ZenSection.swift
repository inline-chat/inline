import InlineKit
import InlineUI
import Logger
import SwiftUI

extension ZenMode {
  /// For a switch: says so when the server could not be reached.
  func end() {
    Task {
      do {
        try await setOn(false)
      } catch {
        Log.shared.error("Failed to end Zen", error: error)
        ToastManager.shared.showToast(
          String(localized: "Could not turn off Zen"),
          type: .error,
          systemImage: "exclamationmark.triangle"
        )
      }
    }
  }
}

/// Zen at the top of the bell menu, only while a Mac has it on. The phone can end it, not start it: it
/// can't tell when its owner leaves the desk.
struct ZenSection: View {
  @ObservedObject private var zen = ZenMode.shared

  var body: some View {
    if zen.isOn {
      Section {
        Toggle(isOn: Binding(get: { zen.isOn }, set: { if !$0 { zen.end() } })) {
          HStack(spacing: 12) {
            NotificationSettingsIcon(systemImage: "apple.meditate", isOn: true)

            VStack(alignment: .leading, spacing: 2) {
              Text("Zen")
                .font(.body)
                .fontWeight(.medium)
              Text("On from your Mac. Urgent nudges only, no badge.")
                .font(.caption)
                .foregroundStyle(.secondary)
                .fixedSize(horizontal: false, vertical: true)
            }
          }
        }
        .tint(Color(ThemeManager.shared.selected.accent))
      }
    }
  }
}

/// The line that opens the night schedule.
struct NightScheduleLine: View {
  @ObservedObject private var settings = INUserSettings.current.notification

  var body: some View {
    NavigationLink {
      NightScheduleView()
    } label: {
      HStack(spacing: 12) {
        Image(systemName: "moon.fill")
          .font(.system(size: 15, weight: .medium))
          .foregroundStyle(.secondary)
          .frame(width: 36)
        Text("Night schedule")
        Spacer(minLength: 8)
        Text((settings.nightSchedule ?? .suggested).summary)
          .foregroundStyle(.secondary)
          .lineLimit(1)
      }
      .font(.subheadline)
    }
  }
}

/// The night schedule: pushes to this phone without sound, between two times.
struct NightScheduleView: View {
  @ObservedObject private var settings = INUserSettings.current.notification
  @ObservedObject private var privacy = INUserSettings.current.privacy

  var body: some View {
    List {
      Section {
        Toggle("Silent at night", isOn: schedule.isEnabled)
          .tint(Color(ThemeManager.shared.selected.accent))
      } footer: {
        Text("No sound on your phone. Urgent nudges still ring.")
      }

      Section {
        NightTimePicker(title: "From", minute: schedule.startMinute)
        NightTimePicker(title: "To", minute: schedule.endMinute)
        LabeledContent("Time Zone", value: timeZone)
      }
      .disabled(!schedule.wrappedValue.isEnabled)
    }
    .navigationTitle("Night schedule")
    .navigationBarTitleDisplayMode(.inline)
  }

  private var schedule: Binding<NightSchedule> {
    Binding(get: { settings.nightSchedule ?? .suggested }, set: { settings.nightSchedule = $0 })
  }

  private var timeZone: String {
    guard let picked = privacy.manualTimeZone else { return TimeZone.autoupdatingCurrent.pickerTitle }
    return String(localized: "\(picked.pickerTitle), picked by you", comment: "A time zone the user chose by hand")
  }
}

private struct NightTimePicker: View {
  let title: LocalizedStringResource
  @Binding var minute: Int

  var body: some View {
    Picker(selection: $minute) {
      ForEach(NightSchedule.choices(including: minute), id: \.self) { choice in
        Text(NightSchedule.text(choice)).tag(choice)
      }
    } label: {
      Text(title)
    }
    .pickerStyle(.menu)
    .tint(.secondary)
  }
}
