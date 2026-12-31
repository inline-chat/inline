import InlineKit
import InlineUI
import SwiftUI

/// What the agent row's host shows; the model changes with the chat.
@MainActor
final class ComposeAgentRowState: ObservableObject {
  @Published var model: ComposeAgentChainModel?
  @Published var isAvailable = false
}

struct ComposeAgentRowHost: View {
  @ObservedObject var state: ComposeAgentRowState
  let onAttach: () -> Void
  let onSettings: (CGRect) -> Void
  let onUsage: (CGRect) -> Void

  var body: some View {
    if let model = state.model {
      ComposeAgentRow(model: model, onAttach: onAttach, onSettings: onSettings, onUsage: onUsage)
    }
  }
}

/// The row under the text in the agent card: plus, the Agent's avatar beside
/// one chip for its model and reasoning (a tap on either opens the settings
/// sheet), the permissions shield, then context. Stop, send and voice stay
/// UIKit after the row; Stop takes its own spot left of send while a turn runs.
struct ComposeAgentRow: View {
  @ObservedObject var model: ComposeAgentChainModel
  let onAttach: () -> Void
  let onSettings: (CGRect) -> Void
  let onUsage: (CGRect) -> Void

  var body: some View {
    HStack(spacing: 0) {
      Button(action: onAttach) {
        // Matches the bar's plus so the switch reads as one control moving.
        Image(systemName: "plus")
          .font(.system(size: 17, weight: .medium))
          .foregroundStyle(.secondary)
          .frame(width: 34, height: 32)
          .contentShape(Rectangle())
      }
      .buttonStyle(.plain)
      .accessibilityLabel("Attach")

      ComposeAgentSettingsChip(model: model, onTap: onSettings)
        .padding(.leading, 2)

      // The row is tight on a phone: the shield alone, its name in the menu.
      if let title = model.permissionTitle {
        ComposeAgentOptionMenu(
          title: title,
          systemImage: model.permissionSymbol,
          automaticTitle: nil,
          options: model.permissionOptions,
          selection: model.selectedPermissionID,
          isDisabled: !model.canEditPermissions,
          accessibilityName: "Permissions",
          showsTitle: false,
          select: model.selectPermission
        )
        .padding(.leading, 2)
      }

      Spacer(minLength: 0)

      if showsUsage {
        ComposeAgentContextRing(fill: model.contextFill, onTap: { frame in
          model.prepareUsage()
          onUsage(frame)
        })
      }
    }
    .lineLimit(1)
    // Labels arrive as settings load; ease them in rather than letting the row jump.
    .animation(.easeOut(duration: 0.18), value: rowShape)
  }

  /// Which optional pieces the row shows, so it animates only when they change.
  private var rowShape: [Bool] {
    [model.permissionTitle != nil, showsUsage]
  }

  /// Usage is the agent owner's; it shows once the bridge reported some.
  private var showsUsage: Bool {
    model.hasUsage
  }
}

/// The Agent's avatar beside one quiet chip for its model and reasoning:
/// "Opus 5.5 High". A tap on either opens `ComposeAgentSettingsSheet` to
/// change them together.
struct ComposeAgentSettingsChip: View {
  @ObservedObject var model: ComposeAgentChainModel
  let onTap: (CGRect) -> Void
  @State private var frame: CGRect = .zero

  var body: some View {
    let titles = Self.titles(model)
    Button {
      onTap(frame)
    } label: {
      HStack(spacing: 6) {
        if let userInfo = model.botUserInfo {
          UserAvatar(userInfo: userInfo, size: 22)
        }
        HStack(spacing: 5) {
          Text(titles.primary)
            .foregroundStyle(.primary)
            .truncationMode(.tail)
            .layoutPriority(1)
          if let secondary = titles.secondary {
            Text(secondary)
              .foregroundStyle(model.isPersistent ? AnyShapeStyle(.indigo) : AnyShapeStyle(.secondary))
              .fixedSize()
          }
          Image(systemName: "chevron.down")
            .font(.system(size: 9, weight: .semibold))
            .foregroundStyle(.secondary)
        }
        .font(.system(size: 14, weight: .medium))
        .padding(.horizontal, 10)
        .frame(height: 28)
        .background(Capsule().fill(Color(.tertiarySystemFill)))
      }
      .frame(maxWidth: 250, alignment: .leading)
      .frame(height: 32)
      .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
    .background {
      GeometryReader { proxy in
        Color.clear
          .onAppear { frame = proxy.frame(in: .global) }
          .onChange(of: proxy.frame(in: .global)) { _, next in frame = next }
      }
    }
    .accessibilityLabel("\(model.agentName) settings")
    .accessibilityValue([titles.primary, titles.secondary].compactMap { $0 }.joined(separator: ", "))
  }

  /// The model's short name, then its reasoning level when it is known.
  /// Without a model the reasoning leads; with neither, the Agent's name.
  static func titles(_ model: ComposeAgentChainModel) -> (primary: String, secondary: String?) {
    let modelTitle = model.modelTitle.map(shortTitle)
    let reasoning = model.reasoningLevelTitle
    if let modelTitle { return (modelTitle, reasoning) }
    if let reasoning { return (reasoning, nil) }
    return (model.agentName, nil)
  }

  /// "Default (recommended)" reads as "Default" in the chip; the sheet keeps the full label.
  static func shortTitle(_ title: String) -> String {
    guard title.hasSuffix(")"), let open = title.range(of: " (", options: .backwards) else { return title }
    let short = title[..<open.lowerBound].trimmingCharacters(in: .whitespaces)
    return short.isEmpty ? title : short
  }
}

/// The chip's sheet: the folder before the first turn, reasoning effort as a
/// slider, a compact model list and permissions, applied as they are picked
/// (from the next message on). Half height on iPhone shows effort and the
/// models together.
struct ComposeAgentSettingsSheet: View {
  @ObservedObject var model: ComposeAgentChainModel
  @Environment(\.dismiss) private var dismiss

  var body: some View {
    NavigationStack {
      Form {
        if model.isBeforeFirstTurn, let title = model.projectTitle, !model.projectOptions.isEmpty {
          Section {
            menuRow(
              "Folder",
              systemImage: "folder",
              value: title,
              options: model.projectOptions,
              selection: model.selectedProjectID,
              select: model.selectProject
            )
          }
          .allowsHitTesting(model.canEdit)
        }

        if model.reasoningTitle != nil, !model.reasoningOptions.isEmpty {
          Section {
            ComposeAgentEffortSlider(
              stops: effortStops,
              selection: model.selectedReasoningID,
              select: model.selectReasoning
            )
            .padding(.vertical, 4)
          } header: {
            Text("Reasoning")
          } footer: {
            if model.isPersistent {
              Text("Works until the task is done, for hours if needed. Uses more of your plan.")
            } else if model.selectedReasoningID == nil, let automatic = model.automaticReasoningTitle {
              Text(automatic)
            }
          }
          .allowsHitTesting(model.canEdit)
        }

        if model.modelTitle != nil {
          Section("Model") {
            if model.modelOptions.isEmpty, let title = model.modelTitle {
              Text(title)
            } else {
              // The harness's default is one row: its model's name, tagged
              // Default, checked unless another model is pinned. The bridge
              // also lists that model as an option, which would repeat it.
              let defaultLabel = model.automaticModelTitle.flatMap { Self.automaticParts($0).detail }
              let defaultOption = defaultLabel.flatMap { label in model.modelOptions.first { $0.label == label } }
              if model.automaticModelTitle != nil {
                choiceRow(
                  defaultLabel ?? String(localized: "Default"),
                  detail: defaultLabel == nil ? nil : String(localized: "Default"),
                  isSelected: model.selectedModelID == nil
                    || (defaultOption != nil && model.selectedModelID == defaultOption?.id)
                ) {
                  model.selectModel(nil)
                }
              }
              ForEach(model.modelOptions.filter { $0.id != defaultOption?.id }) { option in
                choiceRow(option.label, detail: nil, isSelected: model.selectedModelID == option.id) {
                  model.selectModel(option.id)
                }
              }
            }
          }
          .allowsHitTesting(model.canEdit)
        }

        if let title = model.permissionTitle {
          Section {
            menuRow(
              "Permissions",
              systemImage: model.permissionSymbol,
              value: title,
              options: model.permissionOptions,
              selection: model.selectedPermissionID,
              select: model.selectPermission
            )
          }
          .allowsHitTesting(model.canEditPermissions)
        }
      }
      // A short list the eye takes in at once: one line a model, tight rows.
      .environment(\.defaultMinListRowHeight, 40)
      .listSectionSpacing(.compact)
      .navigationTitle(model.agentName)
      .navigationBarTitleDisplayMode(.inline)
      .toolbar {
        if let userInfo = model.botUserInfo {
          ToolbarItem(placement: .topBarLeading) {
            UserAvatar(userInfo: userInfo, size: 26)
          }
        }
        ToolbarItem(placement: .confirmationAction) {
          Button("Done") { dismiss() }
        }
      }
    }
  }

  /// "Auto" first when the harness has a default, then each level.
  private var effortStops: [ComposeAgentEffortSlider.Stop] {
    let levels = model.reasoningOptions.map {
      ComposeAgentEffortSlider.Stop(
        id: $0.id,
        label: $0.label,
        isPersistent: $0.id == AgentPersistentMode.reasoningID
      )
    }
    guard model.automaticReasoningTitle != nil else { return levels }
    return [ComposeAgentEffortSlider.Stop(id: nil, label: String(localized: "Auto"))] + levels
  }

  /// "Use default — Opus 5.5" reads as a title and what it resolves to.
  static func automaticParts(_ title: String) -> (title: String, detail: String?) {
    guard let range = title.range(of: " — ") else { return (title, nil) }
    return (String(title[..<range.lowerBound]), String(title[range.upperBound...]))
  }

  private func choiceRow(
    _ title: String,
    detail: String?,
    isSelected: Bool,
    action: @escaping () -> Void
  ) -> some View {
    Button(action: action) {
      HStack(spacing: 8) {
        Text(title)
          .foregroundStyle(.primary)
        if let detail, !detail.isEmpty {
          Text(detail)
            .foregroundStyle(.secondary)
        }
        Spacer(minLength: 8)
        Image(systemName: "checkmark")
          .font(.body.weight(.semibold))
          .foregroundStyle(.tint)
          .opacity(isSelected ? 1 : 0)
      }
      .lineLimit(1)
      .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
    .listRowInsets(EdgeInsets(top: 0, leading: 16, bottom: 0, trailing: 16))
    .sensoryFeedback(.selection, trigger: isSelected) { _, selected in selected }
    .accessibilityAddTraits(isSelected ? .isSelected : [])
  }

  private func menuRow(
    _ title: LocalizedStringKey,
    systemImage: String,
    value: String,
    options: [AgentConfigurationOption],
    selection: String?,
    select: @escaping (String?) -> Void
  ) -> some View {
    LabeledContent {
      Menu {
        ComposeAgentOptionMenuItems(
          automaticTitle: nil,
          options: options,
          selection: selection,
          select: select
        )
      } label: {
        HStack(spacing: 4) {
          Text(value)
          Image(systemName: "chevron.up.chevron.down")
            .font(.footnote.weight(.medium))
        }
        .foregroundStyle(.secondary)
      }
      .menuOrder(.fixed)
    } label: {
      Label(title, systemImage: systemImage)
    }
  }
}

/// Stop while the Agent works: its own circle just left of send, never in
/// send's place. Sending stays available; a message while it works steers.
struct ComposeAgentStopHost: View {
  @ObservedObject var state: ComposeAgentRowState

  var body: some View {
    if let model = state.model {
      ComposeAgentStopButtonHost(model: model)
    }
  }
}

private struct ComposeAgentStopButtonHost: View {
  @ObservedObject var model: ComposeAgentChainModel

  var body: some View {
    if let work = model.runWork {
      ComposeAgentStopButton(model: model, work: work)
    }
  }
}

/// A glass circle with a stop glyph, ringed by a turning arc while the Agent
/// works, so it reads as "busy, tap to stop" and never as send.
struct ComposeAgentStopButton: View {
  @ObservedObject var model: ComposeAgentChainModel
  /// Grants decide whether this viewer may stop the work.
  @ObservedObject private var grants = AgentGrantStore.shared
  let work: AgentWorkState
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @State private var turning = false
  @State private var taps = 0

  var body: some View {
    let stopping = work.runState == .stopping
    let disabled = model.controlDisabledReason(work) != nil || model.isControlling || stopping
    let name = model.runWorkName(work)
    Button {
      taps += 1
      model.stopRun()
    } label: {
      ZStack {
        Image(systemName: "stop.fill")
          .font(.system(size: 11, weight: .bold))
          .foregroundStyle(.primary)
        Circle()
          .trim(from: 0, to: reduceMotion ? 1 : 0.28)
          .stroke(
            Color.accentColor.opacity(reduceMotion ? 0.35 : 0.9),
            style: StrokeStyle(lineWidth: 2, lineCap: .round)
          )
          .padding(1.5)
          .rotationEffect(.degrees(turning ? 360 : 0))
          .animation(
            reduceMotion ? nil : .linear(duration: 1.1).repeatForever(autoreverses: false),
            value: turning
          )
          .onAppear { turning = true }
      }
      .frame(width: ComposeView.agentStopSize, height: ComposeView.agentStopSize)
      .modifier(ComposeAgentGlassCircle())
      .contentShape(Circle())
    }
    .buttonStyle(.plain)
    .disabled(disabled)
    .opacity(disabled ? 0.45 : 1)
    .sensoryFeedback(.impact(weight: .medium), trigger: taps)
    .accessibilityLabel("Stop \(name)")
  }
}

/// Liquid Glass on iOS 26, a quiet fill before it.
private struct ComposeAgentGlassCircle: ViewModifier {
  func body(content: Content) -> some View {
    if #available(iOS 26.0, *) {
      content.glassEffect(.regular.interactive(), in: .circle)
    } else {
      content.background(Circle().fill(.quaternary))
    }
  }
}

/// A quiet label that opens a native pull-down menu: "Default — X" when the
/// harness has a default, then the options with a checkmark on the choice.
struct ComposeAgentOptionMenu: View {
  let title: String
  let systemImage: String?
  let automaticTitle: String?
  let options: [AgentConfigurationOption]
  let selection: String?
  let isDisabled: Bool
  let accessibilityName: String
  /// Off for a glyph-only label, such as the permissions shield.
  var showsTitle = true
  /// The option that is no further step of the ones above it.
  var apartID: String?
  /// The title's colour, when what is picked should stand out.
  var tint: Color?
  let select: (String?) -> Void

  var body: some View {
    Menu {
      ComposeAgentOptionMenuItems(
        automaticTitle: automaticTitle,
        options: options,
        selection: selection,
        apartID: apartID,
        select: select
      )
    } label: {
      HStack(spacing: 4) {
        if let systemImage {
          Image(systemName: systemImage)
            .font(.system(size: 12, weight: .medium))
        }
        if showsTitle {
          Text(title)
            .truncationMode(.tail)
        }
        Image(systemName: "chevron.down")
          .font(.system(size: 9, weight: .semibold))
          .opacity(0.7)
      }
      .font(.system(size: 14, weight: .medium))
      .foregroundStyle(tint.map(AnyShapeStyle.init) ?? AnyShapeStyle(.secondary))
      .padding(.horizontal, 7)
      .frame(height: 32)
      .frame(maxWidth: 112, alignment: .leading)
      .contentShape(Rectangle())
    }
    .menuOrder(.fixed)
    .buttonStyle(.plain)
    // Hug the title, like the Mac's labels; long titles truncate at 112 pt.
    .fixedSize(horizontal: true, vertical: false)
    // Not `.disabled`: its dimming would flash as settings load. Until they
    // can be edited the label just doesn't open.
    .allowsHitTesting(!isDisabled)
    .accessibilityLabel(accessibilityName)
    .accessibilityValue(title)
  }
}

/// "Default — X" when there is one, then the options with a checkmark on the choice.
struct ComposeAgentOptionMenuItems: View {
  let automaticTitle: String?
  let options: [AgentConfigurationOption]
  let selection: String?
  var apartID: String?
  let select: (String?) -> Void

  var body: some View {
    if let automaticTitle {
      Button {
        select(nil)
      } label: {
        optionLabel(automaticTitle, subtitle: nil, isSelected: selection == nil)
      }
      if !options.isEmpty { Divider() }
    }
    ForEach(options) { option in
      if let apartID, option.id == apartID { Divider() }
      Button {
        select(option.id)
      } label: {
        optionLabel(option.label, subtitle: option.description, isSelected: selection == option.id)
      }
    }
  }

  @ViewBuilder
  private func optionLabel(_ title: String, subtitle: String?, isSelected: Bool) -> some View {
    if isSelected {
      Label {
        menuText(title, subtitle: subtitle)
      } icon: {
        Image(systemName: "checkmark")
      }
    } else {
      menuText(title, subtitle: subtitle)
    }
  }

  @ViewBuilder
  private func menuText(_ title: String, subtitle: String?) -> some View {
    Text(title)
    if let subtitle, !subtitle.isEmpty {
      Text(subtitle)
    }
  }
}

/// How full this thread's context is; a tap opens the usage popover.
private struct ComposeAgentContextRing: View {
  let fill: ComposeAgentChainModel.ContextFill?
  let onTap: (CGRect) -> Void
  @State private var frame: CGRect = .zero

  var body: some View {
    Button {
      onTap(frame)
    } label: {
      ZStack {
        Circle()
          .stroke(.quaternary, lineWidth: 2)
        if let fill {
          Circle()
            .trim(from: 0, to: fill.fraction)
            .stroke(
              fill.fraction >= 0.9 ? AnyShapeStyle(Color.orange) : AnyShapeStyle(.secondary),
              style: StrokeStyle(lineWidth: 2, lineCap: .round)
            )
            .rotationEffect(.degrees(-90))
        }
      }
      .frame(width: 15, height: 15)
      .frame(width: 32, height: 32)
      .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
    .background {
      GeometryReader { proxy in
        Color.clear
          .onAppear { frame = proxy.frame(in: .global) }
          .onChange(of: proxy.frame(in: .global)) { _, next in frame = next }
      }
    }
    .accessibilityLabel("Usage")
    .accessibilityValue(fill.map { "Context \(Int(($0.fraction * 100).rounded())) percent full" } ?? "")
  }
}

/// The usage popover: each account limit as a track, then this thread's
/// context.
struct ComposeAgentUsageView: View {
  @ObservedObject var model: ComposeAgentChainModel

  var body: some View {
    VStack(alignment: .leading, spacing: 12) {
      Text("Usage limits · \(model.agentName)")
        .font(.subheadline)
        .foregroundStyle(.secondary)
      content
    }
    .padding(16)
    .frame(width: 300, alignment: .leading)
  }

  @ViewBuilder
  private var content: some View {
    let windows = model.usageWindows
    if !windows.isEmpty || model.contextFill != nil {
      ForEach(windows) { window in
        track(
          title: window.title,
          detail: window.resetsAt.flatMap { $0 > .now ? Self.resetText($0) : nil },
          value: "\(window.usedPercent)%",
          fraction: Double(window.usedPercent) / 100
        )
      }
      if let fill = model.contextFill {
        if !windows.isEmpty { Divider() }
        track(
          title: String(localized: "Context window"),
          detail: "\(ComposeAgentTokens.text(fill.used)) / \(ComposeAgentTokens.text(fill.window))",
          value: "\(Int((fill.fraction * 100).rounded()))%",
          fraction: fill.fraction
        )
      }
    } else if let description = model.usageItem?.description {
      Text(description)
        .font(.subheadline)
        .foregroundStyle(.secondary)
        .fixedSize(horizontal: false, vertical: true)
    } else if model.settingsState?.phase == .loading {
      // An Agent known to report usage, its settings for this chat on the way.
      HStack(spacing: 6) {
        ProgressView()
        Text("Asking \(model.agentName)…")
          .font(.subheadline)
          .foregroundStyle(.secondary)
      }
    } else {
      Text("No usage reported yet. It shows after \(model.agentName)’s next turn.")
        .font(.subheadline)
        .foregroundStyle(.secondary)
        .fixedSize(horizontal: false, vertical: true)
    }
  }

  private func track(title: String, detail: String?, value: String, fraction: Double) -> some View {
    VStack(alignment: .leading, spacing: 5) {
      HStack(spacing: 8) {
        Text(title)
        Spacer(minLength: 8)
        if let detail {
          Text(detail).foregroundStyle(.secondary)
        }
        Text(value)
          .monospacedDigit()
          .foregroundStyle(.secondary)
      }
      .font(.subheadline)
      ProgressView(value: min(1, max(0, fraction)))
        .tint(fraction >= 0.9 ? .orange : .accentColor)
    }
  }

  /// "Resets at 2:30 PM" today, "Resets Tue 9:30 AM" this week, else a date.
  private static func resetText(_ date: Date) -> String {
    let calendar = Calendar.current
    if calendar.isDateInToday(date) {
      return String(localized: "Resets at \(date.formatted(date: .omitted, time: .shortened))")
    }
    if date.timeIntervalSinceNow < 6 * 24 * 3600 {
      let day = date.formatted(.dateTime.weekday(.abbreviated))
      return String(localized: "Resets \(day) \(date.formatted(date: .omitted, time: .shortened))")
    }
    return String(localized: "Resets \(date.formatted(.dateTime.month(.abbreviated).day()))")
  }
}
