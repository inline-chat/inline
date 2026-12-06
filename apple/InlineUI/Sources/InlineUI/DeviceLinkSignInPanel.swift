import InlineKit
import SwiftUI

/// Scan to sign in, on the new device: a QR code a signed-in iPhone scans from
/// Settings › Devices › Link a Device. Codes rotate about every two minutes.
@MainActor
public final class DeviceLinkSignIn: ObservableObject {
  public enum State: Equatable {
    case starting
    case showing(InlineProtocolDeviceLinkCode, rotatesAt: Date, declined: Bool)
    case failed(String)
  }

  @Published public private(set) var state: State

  #if DEBUG
  /// The `--peerinfo-harness` screenshots show this code instead of asking the server.
  public static var harnessCode: InlineProtocolDeviceLinkCode?
  #endif

  public init(state: State = .starting) {
    self.state = state
  }

  /// Shows codes until another device approves, then returns the login.
  /// Returns nil when cancelled or failed.
  public func run() async -> VerifyCode? {
    state = .starting
    #if DEBUG
    if let code = Self.harnessCode {
      handle(.code(code))
      try? await Task.sleep(for: .seconds(3_600))
      return nil
    }
    #endif
    do {
      return try await ApiClient.shared.signInWithDeviceLink { [weak self] event in
        await self?.handle(event)
      }
    } catch is CancellationError {
      return nil
    } catch {
      guard !Task.isCancelled else { return nil }
      state = .failed(InlineProtocolNativeLogin.userFacingMessage(for: error))
      return nil
    }
  }

  private func handle(_ event: InlineProtocolDeviceLinkEvent) {
    switch event {
    case let .code(code):
      let declined = if case let .showing(_, _, declined) = state { declined } else { false }
      state = .showing(
        code,
        rotatesAt: Date().addingTimeInterval(InlineProtocolNativeLogin.deviceLinkCodeLifetimeSeconds),
        declined: declined
      )
    case .declined:
      if case let .showing(code, rotatesAt, _) = state {
        state = .showing(code, rotatesAt: rotatesAt, declined: true)
      }
    }
  }
}

public struct DeviceLinkSignInPanel: View {
  @StateObject private var model: DeviceLinkSignIn
  @State private var attempt = 0
  private let onSignedIn: (VerifyCode) -> Void

  public init(model: DeviceLinkSignIn? = nil, onSignedIn: @escaping (VerifyCode) -> Void) {
    _model = StateObject(wrappedValue: model ?? DeviceLinkSignIn())
    self.onSignedIn = onSignedIn
  }

  public var body: some View {
    VStack(spacing: 16) {
      Text("Scan with Inline on your iPhone")
        .font(.headline)
        .multilineTextAlignment(.center)

      code
        .frame(width: 184, height: 184)

      VStack(alignment: .leading, spacing: 6) {
        step(1, "Open Inline on your phone")
        step(2, "Settings › Devices › Link a Device")
        step(3, "Point it at this screen")
      }
      .font(.callout)

      footer
        .font(.footnote)
        .foregroundStyle(.secondary)
        .multilineTextAlignment(.center)
        .frame(minHeight: 32, alignment: .top)
    }
    .task(id: attempt) {
      if let result = await model.run() {
        onSignedIn(result)
      }
    }
  }

  @ViewBuilder
  private var code: some View {
    switch model.state {
    case .starting:
      RoundedRectangle(cornerRadius: 14, style: .continuous)
        .fill(Color.secondary.opacity(0.12))
        .overlay(ProgressView())
    case let .showing(code, _, _):
      QRCodeView(code.link)
        .id(code.link)
        .transition(.opacity)
    case .failed:
      RoundedRectangle(cornerRadius: 14, style: .continuous)
        .fill(Color.secondary.opacity(0.12))
        .overlay {
          VStack(spacing: 10) {
            Image(systemName: "qrcode")
              .font(.system(size: 28))
              .foregroundStyle(.secondary)
            Button("Try Again") { attempt += 1 }
          }
        }
    }
  }

  @ViewBuilder
  private var footer: some View {
    switch model.state {
    case .starting:
      Text(" ")
    case let .showing(code, rotatesAt, declined):
      VStack(spacing: 4) {
        if declined {
          Text("Declined on your other device.")
            .foregroundStyle(.orange)
        }
        TimelineView(.periodic(from: .now, by: 1)) { context in
          let seconds = max(0, Int(rotatesAt.timeIntervalSince(context.date).rounded(.up)))
          Text("Browser code \(Self.grouped(code.verificationCode)) · new code in \(seconds) s")
            .monospacedDigit()
        }
      }
    case let .failed(message):
      Text(message)
    }
  }

  private func step(_ number: Int, _ text: LocalizedStringKey) -> some View {
    HStack(alignment: .firstTextBaseline, spacing: 8) {
      Text("\(number)")
        .font(.caption.weight(.semibold))
        .foregroundStyle(.secondary)
        .frame(width: 18, height: 18)
        .background(Circle().fill(Color.secondary.opacity(0.15)))
      Text(text)
    }
  }

  /// "482913" → "482 913"
  static func grouped(_ code: String) -> String {
    guard code.count == 6 else { return code }
    return "\(code.prefix(3)) \(code.suffix(3))"
  }
}
