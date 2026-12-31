import InlineKit
import InlineMacUI
import InlineUI
import SwiftUI

// MARK: - Views

/// The row under the editor: the agents that get this message, or that none does. A change applies to that agent's
/// work in this thread from the next message on.
@available(macOS 26.0, *)
struct ComposeAgentChainBar: View {
  @ObservedObject var model: ComposeAgentChainModel

  var body: some View {
    if model.isAvailable {
      content
        .padding(.leading, 6)
        .padding(.trailing, 8)
        .frame(height: 28)
    }
  }

  @ViewBuilder
  private var content: some View {
    let agents = model.agents
    if agents.count > 1 {
      ComposeAgentGroupRow(agents: agents)
    } else if let agent = agents.first {
      ComposeAgentSoloRow(agent: agent, showsName: model.showsNames)
    } else if let text = model.quietText {
      ComposeAgentQuietRow(
        userInfos: model.quietBotUserInfos,
        text: text,
        shortText: model.quietShortText ?? text,
        detail: model.quietDetail
      )
    }
  }
}

/// One agent: it and its folder at the leading edge; context, model, reasoning and permissions at the trailing edge,
/// as in the empty-page Compose.
@available(macOS 26.0, *)
private struct ComposeAgentSoloRow: View {
  @ObservedObject var agent: ComposeAgentControls
  let showsName: Bool

  var body: some View {
    ViewThatFits(in: .horizontal) {
      if showsName { row(showsName: true) }
      row(showsName: false)
    }
    // Usage and labels can arrive after the first frame; ease them in.
    .animation(.easeOut(duration: 0.18), value: agent.hasUsage)
  }

  private func row(showsName: Bool) -> some View {
    HStack(spacing: 2) {
      if let userInfo = agent.botUserInfo {
        ComposeAgentFace(userInfo: userInfo, showsName: showsName)
          .inlineTooltip(
            verbatim: userInfo.user.displayName,
            description: String(localized: "Gets this message, with these settings. Start with someone else’s name to send it only to them."),
            placement: .above
          )
          .accessibilityLabel("Agent: \(userInfo.user.displayName)")
      }
      ComposeAgentFolderMenu(agent: agent)
      Spacer(minLength: 0)
      ComposeAgentUsageButton(agent: agent)
      ComposeAgentModelMenu(agent: agent)
      ComposeAgentReasoningMenu(agent: agent)
      ComposeAgentPermissionMenu(agent: agent)
    }
  }
}

/// Several agents side by side. What doesn't fit, and each one's folder, permissions and usage, is behind a press on
/// its face.
@available(macOS 26.0, *)
private struct ComposeAgentGroupRow: View {
  let agents: [ComposeAgentControls]

  enum Detail {
    case full, withoutReasoning, withoutNames, faces
  }

  var body: some View {
    ViewThatFits(in: .horizontal) {
      // Three agents' models read at a glance; with their reasoning too they don't.
      if agents.count == 2 { row(.full) }
      row(.withoutReasoning)
      row(.withoutNames)
      row(.faces)
    }
  }

  private func row(_ detail: Detail) -> some View {
    HStack(spacing: 2) {
      ForEach(agents) { agent in
        if detail != .faces, agent.id != agents.first?.id {
          Capsule()
            .fill(.quaternary)
            .frame(width: 1, height: 12)
            .padding(.horizontal, 4)
        }
        ComposeAgentGroupItem(agent: agent, detail: detail)
      }
      Spacer(minLength: 0)
    }
  }
}

@available(macOS 26.0, *)
private struct ComposeAgentGroupItem: View {
  @ObservedObject var agent: ComposeAgentControls
  let detail: ComposeAgentGroupRow.Detail
  @State private var isShowingMore = false
  @State private var isHovering = false

  var body: some View {
    HStack(spacing: 2) {
      if let userInfo = agent.botUserInfo {
        Button {
          agent.prepareUsage()
          isShowingMore.toggle()
        } label: {
          ComposeAgentFace(userInfo: userInfo, showsName: detail == .full || detail == .withoutReasoning)
            .background {
              Capsule()
                .fill(.quaternary)
                .opacity(isHovering || isShowingMore ? 1 : 0)
            }
            .contentShape(Capsule())
            .onHover { isHovering = $0 }
        }
        .buttonStyle(.plain)
        .inlineTooltip(
          verbatim: userInfo.user.displayName,
          description: String(localized: "Gets this message too. Press for its folder, permissions and usage."),
          placement: .above
        )
        .accessibilityLabel("\(userInfo.user.displayName) settings")
        .popover(isPresented: $isShowingMore, arrowEdge: .bottom) {
          ComposeAgentMorePopover(
            agent: agent,
            showsModel: detail == .faces,
            showsReasoning: detail != .full
          )
        }
      }
      if detail != .faces { ComposeAgentModelMenu(agent: agent) }
      if detail == .full { ComposeAgentReasoningMenu(agent: agent) }
    }
  }
}

/// What a row with several agents leaves out for one of them.
@available(macOS 26.0, *)
private struct ComposeAgentMorePopover: View {
  @ObservedObject var agent: ComposeAgentControls
  let showsModel: Bool
  let showsReasoning: Bool

  var body: some View {
    VStack(alignment: .leading, spacing: 12) {
      VStack(alignment: .leading, spacing: 4) {
        line("Folder", isShown: agent.projectTitle != nil) { ComposeAgentFolderMenu(agent: agent) }
        line("Model", isShown: showsModel && agent.modelTitle != nil) { ComposeAgentModelMenu(agent: agent) }
        line("Reasoning", isShown: showsReasoning && agent.reasoningTitle != nil) {
          ComposeAgentReasoningMenu(agent: agent)
        }
        line("Permissions", isShown: agent.permissionTitle != nil) { ComposeAgentPermissionMenu(agent: agent) }
      }
      if agent.hasUsage {
        Divider()
        ComposeAgentUsageDetails(agent: agent, showsContext: true)
      }
    }
    .padding(14)
    .frame(width: 300, alignment: .leading)
  }

  @ViewBuilder
  private func line(_ title: LocalizedStringKey, isShown: Bool, @ViewBuilder value: () -> some View) -> some View {
    if isShown {
      HStack(spacing: 8) {
        Text(title)
        Spacer(minLength: 8)
        // The menu's own padding would set its words in from the edge.
        value().padding(.trailing, -8)
      }
      .font(.callout)
    }
  }
}

/// An agent's thread, and a message that none of them gets.
@available(macOS 26.0, *)
private struct ComposeAgentQuietRow: View {
  let userInfos: [UserInfo]
  let text: String
  let shortText: String
  let detail: String?

  var body: some View {
    HStack(spacing: 2) {
      HStack(spacing: -4) {
        ForEach(userInfos) { UserAvatar(userInfo: $0, size: 16) }
      }
      .padding(.horizontal, 4)
      .opacity(0.45)
      .accessibilityHidden(true)
      ViewThatFits(in: .horizontal) {
        Text(text)
        Text(shortText)
      }
      .font(.system(size: 11.5, weight: .medium))
      .foregroundStyle(.secondary)
      .lineLimit(1)
      Spacer(minLength: 0)
    }
    .contentShape(Rectangle())
    .inlineTooltip(verbatim: text, description: detail, placement: .above)
  }
}

@available(macOS 26.0, *)
struct ComposeAgentFace: View {
  let userInfo: UserInfo
  let showsName: Bool

  var body: some View {
    HStack(spacing: 2) {
      UserAvatar(userInfo: userInfo, size: 16)
        .frame(width: 24, height: 24)
      if showsName {
        Text(userInfo.user.shortDisplayName)
          .font(.system(size: 11.5, weight: .medium))
          .foregroundStyle(.secondary)
          .lineLimit(1)
          .truncationMode(.tail)
          .padding(.trailing, 8)
          .frame(maxWidth: 112, alignment: .leading)
          .fixedSize(horizontal: true, vertical: false)
      }
    }
  }
}

// MARK: - One agent's settings

@available(macOS 26.0, *)
private struct ComposeAgentFolderMenu: View {
  @ObservedObject var agent: ComposeAgentControls

  var body: some View {
    if let title = agent.projectTitle {
      if agent.projectOptions.isEmpty {
        AllChatsComposePillLabel(title: title, systemImage: "folder")
          .fixedSize(horizontal: true, vertical: true)
          .inlineTooltip(
            verbatim: "Folder",
            description: agent.projectDetail ?? String(localized: "The folder this agent works in."),
            placement: .above
          )
      } else {
        AgentConfigurationMenu(
          title: title,
          automaticTitle: nil,
          options: agent.projectOptions,
          selection: agent.selectedProjectID,
          isDisabled: !agent.canEdit,
          tooltipTitle: "Folder",
          tooltipDescription: "Choose the folder for this thread.",
          tooltipPlacement: .above,
          systemImage: "folder",
          select: agent.selectProject
        )
      }
    }
  }
}

@available(macOS 26.0, *)
private struct ComposeAgentModelMenu: View {
  @ObservedObject var agent: ComposeAgentControls

  var body: some View {
    if let title = agent.modelTitle {
      if agent.modelOptions.isEmpty {
        // Not greyed out: the choices arrive a moment after the row.
        AllChatsComposePillLabel(title: title)
          .fixedSize(horizontal: true, vertical: true)
      } else {
        AgentModelConfigurationMenu(
          title: title,
          automaticTitle: agent.automaticModelTitle,
          options: agent.modelOptions,
          defaultID: agent.defaultModelID,
          selection: agent.selectedModelID ?? agent.defaultModelID,
          isDisabled: !agent.canEdit,
          tooltipPlacement: .above,
          select: agent.selectModel
        )
      }
    }
  }
}

@available(macOS 26.0, *)
private struct ComposeAgentReasoningMenu: View {
  @ObservedObject var agent: ComposeAgentControls

  var body: some View {
    if let title = agent.reasoningTitle {
      // A level that isn't known has no word to show, only its glyph.
      let isKnown = agent.reasoningLevelTitle != nil
      if agent.reasoningOptions.isEmpty {
        AllChatsComposePillLabel(
          title: isKnown ? title : nil,
          systemImage: isKnown ? nil : "brain",
          tint: agent.isPersistent ? .indigo : nil
        )
        .fixedSize(horizontal: true, vertical: true)
      } else {
        AgentConfigurationMenu(
          title: title,
          automaticTitle: agent.automaticReasoningTitle,
          options: agent.reasoningOptions,
          selection: agent.selectedReasoningID,
          isDisabled: !agent.canEdit,
          tooltipTitle: "Reasoning",
          tooltipDescription: "Choose reasoning effort for this thread from the next message on.",
          tooltipPlacement: .above,
          systemImage: isKnown ? nil : "brain",
          showsTitle: isKnown,
          apartID: AgentPersistentMode.reasoningID,
          tint: agent.isPersistent ? .indigo : nil,
          select: agent.selectReasoning
        )
      }
    }
  }
}

@available(macOS 26.0, *)
private struct ComposeAgentPermissionMenu: View {
  @ObservedObject var agent: ComposeAgentControls

  var body: some View {
    if let title = agent.permissionTitle {
      AgentConfigurationMenu(
        title: title,
        automaticTitle: nil,
        options: agent.permissionOptions,
        selection: agent.selectedPermissionID,
        isDisabled: !agent.canEditPermissions,
        tooltipTitle: "Permissions",
        tooltipDescription: "What \(agent.agentName) may do without asking. New threads start with your last choice.",
        tooltipPlacement: .above,
        systemImage: agent.permissionSymbol,
        select: agent.selectPermission
      )
    }
  }
}

/// A small ring for how full this thread's context is, with the numbers in
/// its tooltip. Clicking it shows the account's usage limits. With no thread
/// yet there is no context, so the ring follows the most-used limit.
@available(macOS 26.0, *)
struct ComposeAgentUsageButton: View {
  @ObservedObject var agent: ComposeAgentControls
  var showsContext = true
  @State private var isShowingUsage = false

  private var mostUsedLimit: Int? {
    showsContext ? nil : agent.usageWindows.map(\.usedPercent).max()
  }

  var body: some View {
    // Bots whose bridge reports no usage (Muse, Grok) get no ring at all.
    if showsContext ? agent.hasUsage : agent.hasUsageLimits {
      ring
        .transition(.opacity.combined(with: .scale(scale: 0.6)))
    }
  }

  private var ring: some View {
    let fill = showsContext ? agent.contextFill : nil
    let fraction = fill?.fraction ?? mostUsedLimit.map { Double($0) / 100 }
    return Button {
      agent.prepareUsage()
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
      ComposeAgentUsageDetails(agent: agent, showsContext: showsContext)
        .padding(14)
        .frame(width: 300, alignment: .leading)
    }
  }
}

/// The account's limits, one track each, then this thread's context.
@available(macOS 26.0, *)
private struct ComposeAgentUsageDetails: View {
  @ObservedObject var agent: ComposeAgentControls
  let showsContext: Bool

  var body: some View {
    VStack(alignment: .leading, spacing: 12) {
      Text("Usage limits · \(agent.agentName)")
        .font(.callout)
        .foregroundStyle(.secondary)
      content
    }
  }

  @ViewBuilder
  private var content: some View {
    let windows = agent.usageWindows
    let contextFill = showsContext ? agent.contextFill : nil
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
    } else if let description = agent.usageItem?.description {
      Text(description)
        .font(.callout)
        .foregroundStyle(.secondary)
        .fixedSize(horizontal: false, vertical: true)
    } else if agent.settingsState.phase == .loading {
      // An Agent known to report usage, its settings for this chat on the way.
      HStack(spacing: 6) {
        ProgressView().controlSize(.small)
        Text("Asking \(agent.agentName)…")
          .font(.callout)
          .foregroundStyle(.secondary)
      }
    } else {
      Text("No usage reported yet. It shows after \(agent.agentName)’s next turn.")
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
/// chat: a quiet stop square. Sending stays available; a message while it
/// works steers.
@available(macOS 26.0, *)
struct ComposeAgentRunButton: View {
  @ObservedObject var model: ComposeAgentChainModel
  @ObservedObject private var grants = AgentGrantStore.shared
  let size: CGFloat

  var body: some View {
    if let work = model.runWork {
      let name = model.runWorkName(work)
      let disabledReason = model.controlDisabledReason(work)
      Button(action: model.stopRun) {
        Image(systemName: "stop.fill")
          .font(.system(size: size * 0.3, weight: .bold))
          .foregroundStyle(.secondary)
          .frame(width: size, height: size)
        .contentShape(Circle())
      }
      .buttonStyle(.plain)
      .glassEffect(.regular.interactive(), in: .circle)
      .disabled(disabledReason != nil || model.isControlling || work.runState == .stopping)
      .inlineTooltip(
        verbatim: work.runState == .stopping ? "Stopping \(name)…" : "Stop \(name)",
        description: disabledReason ?? "Sending a message still works; it steers the turn.",
        placement: .above
      )
      .accessibilityLabel("Stop \(name)")
    }
  }
}
