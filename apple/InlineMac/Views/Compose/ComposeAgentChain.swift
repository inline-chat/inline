import InlineKit
import InlineMacUI
import InlineUI
import SwiftUI

// MARK: - Views

/// The row under the editor: the Agent and its folder at the leading edge;
/// context, model, reasoning and permissions at the trailing edge, as in the
/// empty-page Compose. A change applies to this Agent's work in this thread from the
/// next message on.
@available(macOS 26.0, *)
struct ComposeAgentChainBar: View {
  @ObservedObject var model: ComposeAgentChainModel

  var body: some View {
    if model.isAvailable {
      HStack(spacing: 2) {
        if let userInfo = model.botUserInfo {
          UserAvatar(userInfo: userInfo, size: 16)
            .frame(width: 24, height: 24)
            .inlineTooltip(
              verbatim: userInfo.user.displayName,
              description: String(localized: "Gets this message and these settings. Start your message with another agent's mention to switch."),
              placement: .above
            )
            .accessibilityLabel("Agent: \(userInfo.user.displayName)")
        }

        if let title = model.projectTitle {
          if model.projectOptions.isEmpty {
            AllChatsComposePillLabel(title: title, systemImage: "folder")
              .fixedSize(horizontal: true, vertical: true)
              .inlineTooltip(
                verbatim: "Folder",
                description: model.projectDetail ?? String(localized: "The folder this agent works in."),
                placement: .above
              )
          } else {
            AgentConfigurationMenu(
              title: title,
              automaticTitle: nil,
              options: model.projectOptions,
              selection: model.selectedProjectID,
              isDisabled: !model.canEdit,
              tooltipTitle: "Folder",
              tooltipDescription: "Choose the folder for this thread.",
              tooltipPlacement: .above,
              systemImage: "folder",
              select: model.selectProject
            )
          }
        }

        Spacer(minLength: 0)

        ComposeAgentUsageButton(model: model)

        if let title = model.modelTitle {
          AgentModelConfigurationMenu(
            title: title,
            // The default is one of the models; a row of its own would repeat it.
            automaticTitle: model.defaultModelID == nil ? model.automaticModelTitle : nil,
            options: model.modelOptions,
            defaultID: model.defaultModelID,
            selection: model.selectedModelID ?? model.defaultModelID,
            isDisabled: !model.canEdit || model.modelOptions.isEmpty,
            tooltipPlacement: .above,
            select: model.selectModel
          )
        }

        if let title = model.reasoningTitle {
          AgentConfigurationMenu(
            title: title,
            automaticTitle: model.automaticReasoningTitle,
            options: model.reasoningOptions,
            selection: model.selectedReasoningID,
            isDisabled: !model.canEdit || model.reasoningOptions.isEmpty,
            tooltipTitle: "Reasoning",
            tooltipDescription: "Choose reasoning effort for this thread from the next message on.",
            tooltipPlacement: .above,
            // A level that isn't known has no word to show, only its glyph.
            systemImage: model.reasoningLevelTitle == nil ? "brain" : nil,
            showsTitle: model.reasoningLevelTitle != nil,
            select: model.selectReasoning
          )
        }

        if let title = model.permissionTitle {
          AgentConfigurationMenu(
            title: title,
            automaticTitle: nil,
            options: model.permissionOptions,
            selection: model.selectedPermissionID,
            isDisabled: !model.canEditPermissions,
            tooltipTitle: "Permissions",
            tooltipDescription: "What \(model.agentName) may do without asking. New threads start with your last choice.",
            tooltipPlacement: .above,
            systemImage: model.permissionSymbol,
            select: model.selectPermission
          )
        }
      }
      .padding(.leading, 6)
      .padding(.trailing, 8)
      .frame(height: 28)
      // Usage and labels can arrive after the first frame; ease them in.
      .animation(.easeOut(duration: 0.18), value: model.hasUsage)
    }
  }
}

/// A small ring for how full this thread's context is, with the numbers in
/// its tooltip. Clicking it shows the account's usage limits. With no thread
/// yet there is no context, so the ring follows the most-used limit.
@available(macOS 26.0, *)
struct ComposeAgentUsageButton: View {
  @ObservedObject var model: ComposeAgentChainModel
  var showsContext = true
  @State private var isShowingUsage = false

  private var mostUsedLimit: Int? {
    showsContext ? nil : model.usageWindows.map(\.usedPercent).max()
  }

  var body: some View {
    // Bots whose bridge reports no usage (Muse, Grok) get no ring at all.
    if showsContext ? model.hasUsage : model.hasUsageLimits {
      ring
        .transition(.opacity.combined(with: .scale(scale: 0.6)))
    }
  }

  private var ring: some View {
    let fill = showsContext ? model.contextFill : nil
    let fraction = fill?.fraction ?? mostUsedLimit.map { Double($0) / 100 }
    return Button {
      model.prepareUsage()
      isShowingUsage.toggle()
    } label: {
      ZStack {
        Circle()
          .stroke(.quaternary, lineWidth: 2)
        if let fraction {
          Circle()
            .trim(from: 0, to: fraction)
            .stroke(
              fraction >= 0.9 ? AnyShapeStyle(Color.orange) : AnyShapeStyle(.secondary),
              style: StrokeStyle(lineWidth: 2, lineCap: .round)
            )
            .rotationEffect(.degrees(-90))
        }
      }
      .frame(width: 12, height: 12)
      .frame(width: 24, height: 24)
      .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
    .inlineTooltip(
      verbatim: fill.map { "Context window: \(Int(($0.fraction * 100).rounded()))% full" } ?? "Usage",
      description: fill.map { "\(ComposeAgentTokens.text($0.used)) / \(ComposeAgentTokens.text($0.window)) tokens used" }
        ?? mostUsedLimit.map { "Your most-used limit is at \($0)%." }
        ?? "Show usage limits.",
      placement: .above
    )
    .accessibilityLabel("Usage")
    .accessibilityValue(fill.map { "Context \(Int(($0.fraction * 100).rounded())) percent full" } ?? "")
    .popover(isPresented: $isShowingUsage, arrowEdge: .bottom) {
      ComposeAgentUsagePopover(model: model, showsContext: showsContext)
    }
  }
}

/// The account's limits, one track each, then this thread's context.
@available(macOS 26.0, *)
private struct ComposeAgentUsagePopover: View {
  @ObservedObject var model: ComposeAgentChainModel
  let showsContext: Bool

  var body: some View {
    VStack(alignment: .leading, spacing: 12) {
      Text("Usage limits · \(model.agentName)")
        .font(.callout)
        .foregroundStyle(.secondary)
      content
    }
    .padding(14)
    .frame(width: 300, alignment: .leading)
  }

  @ViewBuilder
  private var content: some View {
    let windows = model.usageWindows
    let contextFill = showsContext ? model.contextFill : nil
    if !windows.isEmpty || contextFill != nil {
      ForEach(windows) { window in
        track(
          title: window.title,
          detail: window.resetsAt.flatMap { $0 > .now ? BotChatSettingsLayout.resetText($0) : nil },
          value: "\(window.usedPercent)%",
          fraction: Double(window.usedPercent) / 100
        )
      }
      if let fill = contextFill {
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
        .font(.callout)
        .foregroundStyle(.secondary)
        .fixedSize(horizontal: false, vertical: true)
    } else if model.settingsState?.phase == .loading {
      // An Agent known to report usage, its settings for this chat on the way.
      HStack(spacing: 6) {
        ProgressView().controlSize(.small)
        Text("Asking \(model.agentName)…")
          .font(.callout)
          .foregroundStyle(.secondary)
      }
    } else {
      Text("No usage reported yet. It shows after \(model.agentName)’s next turn.")
        .font(.callout)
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
      .font(.callout)
      ProgressView(value: min(1, max(0, fraction)))
        .progressViewStyle(.linear)
        .tint(fraction >= 0.9 ? .orange : .accentColor)
    }
  }
}


/// The circle beside the send button while an Agent's turn runs in this
/// chat: a quiet stop square, or a play glyph to resume paused work. Sending
/// stays available; a message while it works steers.
@available(macOS 26.0, *)
struct ComposeAgentRunButton: View {
  @ObservedObject var model: ComposeAgentChainModel
  @ObservedObject private var grants = AgentGrantStore.shared
  let size: CGFloat

  var body: some View {
    if let work = model.runWork {
      let paused = work.runState == .paused
      let name = model.runWorkName(work)
      let disabledReason = model.controlDisabledReason(work)
      Button(action: model.toggleRun) {
        Image(systemName: paused ? "play.fill" : "stop.fill")
          .font(.system(size: size * 0.3, weight: .bold))
          .foregroundStyle(.secondary)
          .frame(width: size, height: size)
        .contentShape(Circle())
      }
      .buttonStyle(.plain)
      .glassEffect(.regular.interactive(), in: .circle)
      .disabled(disabledReason != nil || model.isControlling || work.runState == .stopping)
      .inlineTooltip(
        verbatim: paused ? "Resume \(name)" : (work.runState == .stopping ? "Stopping \(name)…" : "Stop \(name)"),
        description: disabledReason ?? (paused ? "Continue the paused work." : "Sending a message still works; it steers the turn."),
        placement: .above
      )
      .accessibilityLabel(paused ? "Resume \(name)" : "Stop \(name)")
    }
  }
}
