import AppKit
import InlineKit
import InlineUI
import RealtimeV2
import SwiftUI

/// Settings › Devices › Link a Device: paste the sign-in link a CLI or another
/// device on this network shows, confirm it's you, and sign it in.
struct LinkDeviceSheet: View {
  @Environment(\.realtimeV2) private var realtimeV2
  @Environment(\.dismiss) private var dismiss

  @State private var linkText = ""
  @State private var linkError: String?
  @State private var approval: DeviceLoginApproval?
  @State private var signedIn: (request: DeviceLoginRequest, sessionId: Int64)?
  @State private var isUndoing = false
  @State private var undone = false

  let onChange: () -> Void

  /// - Parameter approval: a request already found, for the debug harness.
  init(approval: DeviceLoginApproval? = nil, onChange: @escaping () -> Void) {
    _approval = State(initialValue: approval)
    self.onChange = onChange
  }

  var body: some View {
    Group {
      if let signedIn {
        approved(signedIn.request, sessionId: signedIn.sessionId)
      } else if let approval {
        DeviceLoginApprovalView(
          approval: approval,
          thisDevice: "Mac",
          onApprove: { approve(approval) },
          onDecline: { decline(approval) },
          onDismiss: { dismiss() }
        )
        .padding(.top, 20)
      } else {
        pasteLink
      }
    }
    .frame(width: 400, height: 460)
  }

  private var pasteLink: some View {
    VStack(alignment: .leading, spacing: 14) {
      Text("Link a Device")
        .font(.title2.weight(.semibold))
      Text(
        "Paste the sign-in link shown by the Inline CLI or another device on the same network as this Mac. For one on another network, scan its code with Inline on your iPhone."
      )
      .foregroundStyle(.secondary)
      .fixedSize(horizontal: false, vertical: true)

      TextField("Sign-in link", text: $linkText)
        .textFieldStyle(.roundedBorder)
        .onSubmit(continueWithLink)
        .onAppear(perform: prefillFromPasteboard)

      if let linkError {
        Text(linkError)
          .font(.callout)
          .foregroundStyle(.red)
      }

      Spacer()

      HStack {
        Spacer()
        Button("Cancel", role: .cancel) { dismiss() }
          .keyboardShortcut(.cancelAction)
        Button("Continue", action: continueWithLink)
          .keyboardShortcut(.defaultAction)
          .disabled(linkText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
      }
    }
    .padding(20)
  }

  private func approved(_ request: DeviceLoginRequest, sessionId: Int64) -> some View {
    VStack(spacing: 14) {
      Spacer()
      Image(systemName: undone ? "arrow.uturn.backward.circle" : "checkmark.circle.fill")
        .font(.system(size: 44))
        .foregroundStyle(undone ? Color.secondary : Color.green)
      Text(undone ? "Signed Out \(request.title)" : "Signed In on \(request.title)")
        .font(.title3.weight(.semibold))
        .multilineTextAlignment(.center)
      Text(request.appDescription)
        .foregroundStyle(.secondary)
      Spacer()
      HStack {
        if !undone {
          Button("Undo") { undo(sessionId: sessionId) }
            .disabled(isUndoing)
        }
        Spacer()
        Button("Done") { dismiss() }
          .keyboardShortcut(.defaultAction)
      }
    }
    .padding(20)
  }

  /// A link the user just copied is the common case: fill it in.
  private func prefillFromPasteboard() {
    guard linkText.isEmpty,
          let text = NSPasteboard.general.string(forType: .string),
          DeviceLoginLink.parse(text) != nil
    else { return }
    linkText = text.trimmingCharacters(in: .whitespacesAndNewlines)
  }

  private func continueWithLink() {
    guard let link = DeviceLoginLink.parse(linkText) else {
      linkError = String(localized: "That isn't an Inline sign-in link.")
      return
    }
    linkError = nil
    // A link can be sent from anywhere, so a pasted one only signs in a device
    // on this Mac's network.
    let approval = DeviceLoginApproval(link: link, pasted: true)
    self.approval = approval
    Task { await approval.load(realtime: realtimeV2) }
  }

  private func approve(_ approval: DeviceLoginApproval) {
    guard let request = approval.request else { return }
    Task {
      // Touch ID or the Mac's password, then sign it in.
      if let sessionId = await approval.approve(realtime: realtimeV2, confirmOwner: true) {
        signedIn = (request, sessionId)
        onChange()
      }
    }
  }

  /// Nothing is sent: the request expires on its own.
  private func decline(_ approval: DeviceLoginApproval) {
    approval.decline()
    dismiss()
  }

  private func undo(sessionId: Int64) {
    isUndoing = true
    Task {
      defer { isUndoing = false }
      do {
        try await DeviceLoginApproval.undo(sessionId: sessionId, realtime: realtimeV2)
        undone = true
        onChange()
      } catch {
        linkError = error.localizedDescription
      }
    }
  }
}
