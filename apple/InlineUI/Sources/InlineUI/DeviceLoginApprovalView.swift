import InlineKit
import SwiftUI

/// "Sign in on MacBook Pro?" — what the signed-in device shows after scanning
/// or pasting a sign-in code. The host handles the actions and dismissal.
public struct DeviceLoginApprovalView: View {
  @ObservedObject private var approval: DeviceLoginApproval
  private let thisDevice: String
  private let onApprove: () -> Void
  private let onDecline: () -> Void
  private let onDismiss: () -> Void

  /// - Parameter thisDevice: "iPhone", "iPad" or "Mac", for "Same as this iPhone".
  public init(
    approval: DeviceLoginApproval,
    thisDevice: String,
    onApprove: @escaping () -> Void,
    onDecline: @escaping () -> Void,
    onDismiss: @escaping () -> Void
  ) {
    self.approval = approval
    self.thisDevice = thisDevice
    self.onApprove = onApprove
    self.onDecline = onDecline
    self.onDismiss = onDismiss
  }

  public var body: some View {
    switch approval.phase {
    case .loading, .declined:
      ProgressView()
        .controlSize(.large)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    case let .ready(request), let .approving(request), let .approved(request, _):
      requestContent(request, isWorking: approval.phase != .ready(request))
    case let .failed(failure):
      failureContent(failure)
    }
  }

  private func requestContent(_ request: DeviceLoginRequest, isWorking: Bool) -> some View {
    VStack(spacing: 0) {
      ScrollView {
        VStack(spacing: 20) {
          Image(systemName: request.systemImage)
            .font(.system(size: 44, weight: .regular))
            .foregroundStyle(.tint)
            .padding(.top, 8)

          VStack(spacing: 6) {
            Text("Sign in on \(request.title)?")
              .font(.title2.weight(.semibold))
              .multilineTextAlignment(.center)
            Text("It will be able to read your chats and send messages as you.")
              .font(.callout)
              .foregroundStyle(.secondary)
              .multilineTextAlignment(.center)
          }

          details(request)

          Label {
            Text(
              "Only continue if you are setting up this device yourself. Inline never asks you to scan a code to verify your account or join a space."
            )
          } icon: {
            Image(systemName: "exclamationmark.shield")
          }
          .font(.footnote)
          .foregroundStyle(.secondary)
          .frame(maxWidth: .infinity, alignment: .leading)
        }
        .padding(.horizontal, 20)
        .padding(.bottom, 12)
      }

      // Deny is as visible as approve.
      VStack(spacing: 10) {
        Button(action: onApprove) {
          ZStack {
            Text("Sign In").opacity(isWorking ? 0 : 1)
            if isWorking { ProgressView().controlSize(.small) }
          }
          .frame(maxWidth: .infinity)
        }
        .buttonStyle(.borderedProminent)
        .keyboardShortcut(.defaultAction)

        Button(action: onDecline) {
          Text("Don't Allow").frame(maxWidth: .infinity)
        }
        .buttonStyle(.bordered)
        .keyboardShortcut(.cancelAction)
      }
      .controlSize(.large)
      .disabled(isWorking)
      .padding(.horizontal, 20)
      .padding(.bottom, 16)
    }
  }

  private func details(_ request: DeviceLoginRequest) -> some View {
    VStack(spacing: 0) {
      detailRow("App", request.appDescription)
      if !request.deviceDescription.isEmpty {
        Divider().padding(.leading, 14)
        detailRow("Device", request.deviceDescription)
      }
      Divider().padding(.leading, 14)
      detailRow("Started", startedText(request.startedAt))
      if request.sameNetwork {
        Divider().padding(.leading, 14)
        detailRow("Network", String(localized: "Same as this \(thisDevice)"))
      }
    }
    .background(
      RoundedRectangle(cornerRadius: 12, style: .continuous)
        .fill(Color.secondary.opacity(0.1))
    )
  }

  private func detailRow(_ label: LocalizedStringKey, _ value: String) -> some View {
    HStack(alignment: .firstTextBaseline, spacing: 12) {
      Text(label)
        .foregroundStyle(.secondary)
      Spacer(minLength: 8)
      Text(value)
        .multilineTextAlignment(.trailing)
    }
    .font(.callout)
    .padding(.horizontal, 14)
    .padding(.vertical, 10)
  }

  private func startedText(_ date: Date) -> String {
    let seconds = Date().timeIntervalSince(date)
    if seconds < 60 { return String(localized: "Just now") }
    return date.formatted(.relative(presentation: .named))
  }

  private func failureSymbol(_ failure: DeviceLoginApprovalFailure) -> String {
    switch failure {
    case .approverTooFresh: "clock.badge.exclamationmark"
    case .differentNetwork: "qrcode.viewfinder"
    default: "exclamationmark.triangle"
    }
  }

  private func failureContent(_ failure: DeviceLoginApprovalFailure) -> some View {
    VStack(spacing: 16) {
      Spacer(minLength: 0)
      Image(systemName: failureSymbol(failure))
        .font(.system(size: 40))
        .foregroundStyle(.secondary)
      Text(failure.title)
        .font(.title3.weight(.semibold))
      Text(failure.message(thisDevice: thisDevice))
        .font(.callout)
        .foregroundStyle(.secondary)
        .multilineTextAlignment(.center)
        .padding(.horizontal, 20)
      Spacer(minLength: 0)
      Button(action: onDismiss) {
        Text("OK").frame(maxWidth: .infinity)
      }
      .buttonStyle(.borderedProminent)
      .controlSize(.large)
      .keyboardShortcut(.defaultAction)
      .padding(.horizontal, 20)
      .padding(.bottom, 16)
    }
  }
}
