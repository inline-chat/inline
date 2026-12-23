import InlineShare
import SwiftUI

/// Replaces the picker from Send until the sheet closes.
struct ShareDeliveryView: View {
  let progress: ShareProgress?
  let chatCount: Int
  let isComplete: Bool

  @Environment(\.accessibilityReduceMotion) private var reduceMotion

  var body: some View {
    VStack(spacing: 16) {
      ShareProgressRing(
        progress: progress?.fraction,
        reportedProgress: uploadedFraction,
        isComplete: isComplete
      )
      .frame(width: 64, height: 64)

      VStack(spacing: 4) {
        Text(title)
          .font(.subheadline.weight(.semibold))
          .foregroundStyle(.primary)
          .contentTransition(.opacity)

        if let detail {
          Text(detail)
            .font(.caption.monospacedDigit())
            .foregroundStyle(.secondary)
            .contentTransition(.numericText(value: progress?.fraction ?? 0))
        }
      }
      .lineLimit(1)
    }
    .padding(.horizontal, 32)
    .frame(maxWidth: .infinity, maxHeight: .infinity)
    .animation(reduceMotion ? nil : .smooth(duration: 0.24), value: progress)
    .animation(reduceMotion ? nil : .smooth(duration: 0.28), value: isComplete)
  }

  private var title: String {
    if isComplete {
      return chatCount > 1 ? String(localized: "Sent to \(chatCount) chats") : String(localized: "Sent")
    }
    guard let progress else { return String(localized: "Sending") }
    switch progress.stage {
    case .sending: return String(localized: "Sending")
    case .preparing: return String(localized: "Preparing")
    case .uploading:
      guard progress.totalFiles > 1 else { return String(localized: "Sending") }
      return String(localized: "Uploading \(min(progress.uploadedFiles + 1, progress.totalFiles)) of \(progress.totalFiles)")
    }
  }

  private var detail: String? {
    guard !isComplete, let progress, progress.stage == .uploading,
          let sent = progress.sentBytes, let total = progress.totalBytes, let uploadedFraction
    else { return nil }
    let sentText = sent.formatted(.byteCount(style: .file))
    let totalText = total.formatted(.byteCount(style: .file))
    let percent = uploadedFraction.formatted(.percent.precision(.fractionLength(0)))
    return String(
      localized: "\(percent) · \(sentText) of \(totalText)",
      comment: "Upload progress; first value is the percentage, second is accepted bytes, and third is total bytes."
    )
  }

  private var uploadedFraction: Double? {
    guard let sent = progress?.sentBytes, let total = progress?.totalBytes, total > 0 else { return nil }
    return min(1, Double(sent) / Double(total))
  }
}

private struct ShareProgressRing: View {
  let progress: Double?
  let reportedProgress: Double?
  let isComplete: Bool

  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @State private var displayedProgress: Double = 0
  @State private var showCheckmark = false

  private var clampedProgress: Double {
    min(max(progress ?? 0, 0), 1)
  }

  private var ringColor: Color {
    isComplete ? .green : .accentColor
  }

  private var isIndeterminate: Bool {
    progress == nil && !isComplete
  }

  var body: some View {
    ZStack {
      Circle()
        .stroke(Color.secondary.opacity(0.18), lineWidth: 4)

      if isIndeterminate {
        if reduceMotion {
          progressArc(trim: 0.22)
            .rotationEffect(.degrees(-90))
        } else {
          ShareIndeterminateProgressArc(color: ringColor)
        }
      } else {
        progressArc(trim: isComplete ? 1 : max(displayedProgress, 0.04))
          .rotationEffect(.degrees(-90))
          .transition(.opacity)
      }

      Image(systemName: "checkmark")
        .font(.system(size: 23, weight: .bold))
        .foregroundStyle(.green)
        .scaleEffect(showCheckmark ? 1 : 0.55)
        .opacity(showCheckmark ? 1 : 0)
    }
    .animation(reduceMotion ? nil : .easeInOut(duration: 0.18), value: isIndeterminate)
    .animation(reduceMotion ? nil : .easeInOut(duration: 0.24), value: isComplete)
    .onAppear {
      if reduceMotion {
        displayedProgress = clampedProgress
        showCheckmark = isComplete
        return
      }

      if isComplete {
        displayedProgress = 0.82
        withAnimation(.snappy(duration: 0.28, extraBounce: 0)) {
          displayedProgress = 1
        }
        withAnimation(.spring(duration: 0.34, bounce: 0.28).delay(0.12)) {
          showCheckmark = true
        }
      } else {
        withAnimation(.snappy(duration: 0.24, extraBounce: 0)) {
          displayedProgress = clampedProgress
        }
      }
    }
    .onChange(of: progress) { _, newValue in
      guard let newValue else { return }
      let nextProgress = max(displayedProgress, min(max(newValue, 0), 1))
      if reduceMotion {
        displayedProgress = nextProgress
      } else {
        withAnimation(.snappy(duration: 0.24, extraBounce: 0)) {
          displayedProgress = nextProgress
        }
      }
    }
    .onChange(of: isComplete) { _, completed in
      if reduceMotion {
        displayedProgress = completed ? 1 : displayedProgress
        showCheckmark = completed
      } else if completed {
        withAnimation(.snappy(duration: 0.28, extraBounce: 0)) {
          displayedProgress = 1
        }
        withAnimation(.spring(duration: 0.34, bounce: 0.28).delay(0.12)) {
          showCheckmark = true
        }
      }
    }
    .accessibilityElement(children: .ignore)
    .accessibilityLabel(accessibilityProgressLabel)
    .accessibilityValue(accessibilityProgressValue)
  }

  private var accessibilityProgressLabel: String {
    if isComplete { return String(localized: "Sent") }
    return reportedProgress == nil ? String(localized: "Share progress") : String(localized: "Upload progress")
  }

  private var accessibilityProgressValue: String {
    if isIndeterminate { return String(localized: "Sending") }
    return (isComplete ? 1 : reportedProgress ?? clampedProgress)
      .formatted(.percent.precision(.fractionLength(0)))
  }

  private func progressArc(trim: Double) -> some View {
    Circle()
      .trim(from: 0, to: trim)
      .stroke(
        ringColor,
        style: StrokeStyle(lineWidth: 4, lineCap: .round, lineJoin: .round)
      )
  }
}

private struct ShareIndeterminateProgressArc: View {
  let color: Color

  var body: some View {
    TimelineView(.animation(minimumInterval: 1 / 60)) { context in
      let duration = 0.85
      let elapsed = context.date.timeIntervalSinceReferenceDate
      let phase = elapsed.truncatingRemainder(dividingBy: duration) / duration

      Circle()
        .trim(from: 0, to: 0.22)
        .stroke(
          color,
          style: StrokeStyle(lineWidth: 4, lineCap: .round, lineJoin: .round)
        )
        .rotationEffect(.degrees((phase * 360) - 90))
    }
  }
}
