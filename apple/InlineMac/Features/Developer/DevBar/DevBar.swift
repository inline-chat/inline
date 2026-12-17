import AppKit
import InlineUI
import MacDevtools
import MacTheme
import SwiftUI

/// A compact strip along the bottom of the main window: live FPS, frame time, memory, CPU and launch time on the
/// left, quick appearance switches on the right. Hidden by default; Window ▸ Show Dev Bar (⌥⌘B) toggles it.
enum DevBarPreference {
  static let visibleKey = "devBar.visible"

  static var isVisible: Bool {
    get { UserDefaults.standard.bool(forKey: visibleKey) }
    set { UserDefaults.standard.set(newValue, forKey: visibleKey) }
  }

  static func toggle() {
    isVisible.toggle()
  }
}

struct DevBar: View {
  static let height: CGFloat = 28

  @State private var frames = DevBarFrameMonitor()
  @State private var process = DevBarProcessMonitor()

  var body: some View {
    HStack(spacing: 0) {
      DevBarMetricsView(frames: frames, process: process)
        .fixedSize()
        .padding(.leading, 10)

      Spacer(minLength: 12)

      ViewThatFits(in: .horizontal) {
        DevBarControls(layout: .full)
        DevBarControls(layout: .compact)
      }
      .padding(.trailing, 6)
    }
    .frame(height: Self.height)
    .frame(maxWidth: .infinity)
    .background(.bar)
    .overlay(alignment: .top) { Divider() }
    .background(DevBarDisplayLinkProbe(monitor: frames))
    .controlSize(.small)
    .onAppear { process.start() }
    .onDisappear {
      process.stop()
      frames.stop()
    }
  }
}

// MARK: - Metrics

private struct DevBarMetricsView: View {
  let frames: DevBarFrameMonitor
  let process: DevBarProcessMonitor

  var body: some View {
    HStack(spacing: 10) {
      HStack(spacing: 5) {
        DevBarSparkline(values: frames.history, color: fpsColor)
          .frame(width: 40, height: 14)
        metric("\(frames.fps)", unit: "fps", color: fpsColor)
          .frame(minWidth: 46, alignment: .leading)
      }
      .help("Frames per second on this window's display (max \(frames.maxFPS) Hz). Late frames mean a busy main thread.")

      metric(String(format: "%.0f", frames.worstFrameMs), unit: "ms", color: worstColor)
        .frame(minWidth: 36, alignment: .leading)
        .help("Longest frame in the last half second. One frame is \(String(format: "%.1f", budgetMs)) ms here.")

      Button {
        frames.resetDroppedFrames()
      } label: {
        metric("\(frames.droppedFrames)", unit: "drop", color: frames.droppedFrames > 0 ? .orange : .secondary)
      }
      .buttonStyle(.plain)
      .help("Frames missed since the bar opened. Click to reset.")

      divider

      metric(memory, unit: "MB", label: "mem")
        .help("Memory footprint (what Activity Monitor shows), \(process.sample?.threads ?? 0) threads.")

      metric(cpu, unit: "%", label: "cpu")
        .frame(minWidth: 48, alignment: .leading)
        .help("CPU use of this process across all cores.")

      if let (milestone, seconds) = LaunchTimeline.latest {
        divider
        metric(String(format: "%.2f", seconds), unit: "s", label: "load")
          .help(launchHelp(latest: milestone))
      }
    }
    .font(.system(size: 11, design: .monospaced))
    .monospacedDigit()
  }

  private var divider: some View {
    Divider().frame(height: 12)
  }

  private func metric(_ value: String, unit: String, label: String? = nil, color: Color = .primary) -> some View {
    HStack(alignment: .firstTextBaseline, spacing: 3) {
      if let label {
        Text(label).foregroundStyle(.secondary)
      }
      Text(value).foregroundStyle(color).fontWeight(.medium)
      Text(unit).foregroundStyle(.tertiary)
    }
    .lineLimit(1)
  }

  private var budgetMs: Double { 1_000 / Double(max(frames.maxFPS, 1)) }

  private var fpsColor: Color {
    let ratio = Double(frames.fps) / Double(max(frames.maxFPS, 1))
    if frames.fps == 0 { return .secondary }
    if ratio >= 0.9 { return .green }
    if ratio >= 0.6 { return .yellow }
    return .red
  }

  private var worstColor: Color {
    let frames = frames.worstFrameMs / budgetMs
    if frames <= 1.5 { return .primary }
    if frames <= 4 { return .orange }
    return .red
  }

  private var memory: String {
    guard let bytes = process.sample?.footprintBytes else { return "–" }
    return String(format: "%.0f", Double(bytes) / 1_048_576)
  }

  private var cpu: String {
    guard let percent = process.sample?.cpuPercent else { return "–" }
    return String(format: "%.0f", percent)
  }

  private func launchHelp(latest: LaunchTimeline.Milestone) -> String {
    let lines = LaunchTimeline.Milestone.allCases.compactMap { milestone -> String? in
      guard let seconds = LaunchTimeline.marks[milestone] else { return nil }
      return String(localized: "\(milestone.title): \(Int((seconds * 1_000).rounded())) ms")
    }
    return (["App load from process start"] + lines).joined(separator: "\n")
  }
}

private struct DevBarSparkline: View {
  let values: [Double]
  let color: Color

  var body: some View {
    Canvas { context, size in
      let count = DevBarFrameMonitor.historyCount
      let slot = size.width / CGFloat(count)
      let barWidth = max(1, slot - 0.5)
      let offset = count - values.count
      for (index, value) in values.enumerated() {
        let height = max(1, size.height * value)
        let rect = CGRect(
          x: CGFloat(offset + index) * slot,
          y: size.height - height,
          width: barWidth,
          height: height
        )
        context.fill(Path(rect), with: .color(color.opacity(0.35 + 0.65 * value)))
      }
    }
    .background(.quaternary.opacity(0.5), in: .rect(cornerRadius: 2))
  }
}

/// Drives the frame monitor from the hosting window's display link, so the rate follows the screen it is on.
private struct DevBarDisplayLinkProbe: NSViewRepresentable {
  let monitor: DevBarFrameMonitor

  func makeNSView(context _: Context) -> ProbeView {
    ProbeView(monitor: monitor)
  }

  func updateNSView(_: ProbeView, context _: Context) {}

  static func dismantleNSView(_ view: ProbeView, coordinator _: ()) {
    view.stopLink()
  }

  final class ProbeView: NSView {
    private let monitor: DevBarFrameMonitor
    private var link: CADisplayLink?

    init(monitor: DevBarFrameMonitor) {
      self.monitor = monitor
      super.init(frame: .zero)
    }

    @available(*, unavailable)
    required init?(coder _: NSCoder) { fatalError() }

    override func hitTest(_: NSPoint) -> NSView? { nil }

    override func viewDidMoveToWindow() {
      super.viewDidMoveToWindow()
      stopLink()
      guard window != nil else { return }
      // The link retains its target; `stopLink` on removal breaks the cycle.
      let link = displayLink(target: self, selector: #selector(tick(_:)))
      link.add(to: .main, forMode: .common)
      self.link = link
    }

    func stopLink() {
      link?.invalidate()
      link = nil
      monitor.stop()
    }

    @objc private func tick(_ link: CADisplayLink) {
      monitor.frame(link, screen: window?.screen)
    }
  }
}

// MARK: - Controls

private struct DevBarControls: View {
  enum Layout { case full, compact }

  let layout: Layout
  @ObservedObject private var settings = AppSettings.shared

  var body: some View {
    HStack(spacing: 6) {
      Picker("Appearance", selection: $settings.appearance) {
        Image(systemName: "sun.max").tag(AppAppearance.light).help("Light")
        Image(systemName: "moon").tag(AppAppearance.dark).help("Dark")
        Image(systemName: "circle.lefthalf.filled").tag(AppAppearance.system).help("Auto")
      }
      .pickerStyle(.segmented)
      .labelsHidden()
      .fixedSize()
      .help("Appearance")

      Picker("Messages", selection: $settings.messageRenderStyle) {
        ForEach(MessageRenderStyle.allCases, id: \.self) { style in
          Text(style.title).tag(style)
        }
      }
      .pickerStyle(.segmented)
      .labelsHidden()
      .fixedSize()
      .help("Message style")

      if layout == .full {
        Menu {
          Picker("Theme", selection: $settings.appTheme) {
            ForEach(AppThemePreset.allCases) { preset in
              Text(preset.title).tag(preset)
            }
          }
          .pickerStyle(.inline)
        } label: {
          Image(systemName: "paintpalette")
        }
        .menuStyle(.borderlessButton)
        .menuIndicator(.hidden)
        .fixedSize()
        .help("Theme: \(settings.appTheme.title)")

        ControlGroup {
          Button {
            settings.decreaseChatTextSize()
          } label: {
            Image(systemName: "textformat.size.smaller")
          }
          .disabled(!settings.canDecreaseChatTextSize)
          .help("Smaller text")

          Button {
            settings.increaseChatTextSize()
          } label: {
            Image(systemName: "textformat.size.larger")
          }
          .disabled(!settings.canIncreaseChatTextSize)
          .help("Larger text")
        }
        .fixedSize()

        Toggle(isOn: $settings.centeredChats) {
          Image(systemName: "text.aligncenter")
        }
        .toggleStyle(.button)
        .help("Centered chats")

        Toggle(isOn: $settings.usesCompactToolbar) {
          Image(systemName: "menubar.rectangle")
        }
        .toggleStyle(.button)
        .help("Compact toolbar")
      }

      overflowMenu
    }
  }

  private var overflowMenu: some View {
    Menu {
      if layout == .compact {
        Picker("Theme", selection: $settings.appTheme) {
          ForEach(AppThemePreset.allCases) { preset in
            Text(preset.title).tag(preset)
          }
        }
        Toggle("Centered Chats", isOn: $settings.centeredChats)
        Toggle("Compact Toolbar", isOn: $settings.usesCompactToolbar)
        Button("Larger Text") { settings.increaseChatTextSize() }
          .disabled(!settings.canIncreaseChatTextSize)
        Button("Smaller Text") { settings.decreaseChatTextSize() }
          .disabled(!settings.canDecreaseChatTextSize)
      }
      Button("Reset Text Size") { settings.resetChatTextSize() }
      Divider()
      Picker("Sidebar Rows", selection: $settings.sidebarItemSize) {
        ForEach(SidebarItemSize.allCases) { size in
          Text(size.title).tag(size)
        }
      }
      Picker("Selected Row", selection: $settings.sidebarActiveRowStyle) {
        ForEach(SidebarActiveRowStyle.allCases) { style in
          Text(style.title).tag(style)
        }
      }
      Toggle("Sidebar Glass and Tint", isOn: $settings.sidebarGlassAndTintEnabled)
      Divider()
      Button("Open Devtools") { MacDevtoolsWindowController.show() }
      Button("Hide Dev Bar") { DevBarPreference.isVisible = false }
    } label: {
      Image(systemName: "ellipsis.circle")
    }
    .menuStyle(.borderlessButton)
    .menuIndicator(.hidden)
    .fixedSize()
    .help("More")
  }
}
