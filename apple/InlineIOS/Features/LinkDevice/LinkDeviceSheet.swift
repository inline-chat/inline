import AVFoundation
import InlineKit
import InlineUI
import Logger
import RealtimeV2
import SwiftUI
import UIKit
import VisionKit

/// Settings › Devices › Link a Device: scan the code another device shows and
/// sign it in. Only this in-app scanner can approve; the system camera opens
/// the browser page instead.
struct LinkDeviceSheet: View {
  @Environment(\.realtimeV2) private var realtimeV2
  @Environment(\.dismiss) private var dismiss

  @State private var approval: DeviceLoginApproval?
  @State private var camera = CameraAccess.current
  @State private var scanHint: String?

  let onApproved: (DeviceLoginRequest, Int64) -> Void

  /// - Parameter approval: a request already found, for the debug harness.
  init(approval: DeviceLoginApproval? = nil, onApproved: @escaping (DeviceLoginRequest, Int64) -> Void) {
    _approval = State(initialValue: approval)
    self.onApproved = onApproved
  }

  var body: some View {
    NavigationStack {
      Group {
        if let approval {
          DeviceLoginApprovalView(
            approval: approval,
            thisDevice: UIDevice.current.model,
            onApprove: approve,
            onDecline: decline,
            onDismiss: { dismiss() }
          )
          .padding(.top, 8)
        } else {
          scanner
        }
      }
      .navigationTitle(approval == nil ? "Link a Device" : "")
      .navigationBarTitleDisplayMode(.inline)
      .toolbar {
        ToolbarItem(placement: .cancellationAction) {
          Button("Cancel", action: cancel)
        }
      }
    }
    .task {
      if camera == .notDetermined {
        _ = await AVCaptureDevice.requestAccess(for: .video)
        camera = CameraAccess.current
      }
    }
  }

  @ViewBuilder
  private var scanner: some View {
    switch camera {
    case .ready:
      ZStack(alignment: .bottom) {
        LoginCodeScanner(onCode: scanned)
          .ignoresSafeArea()
        Text(scanHint ?? String(localized: "Scan the code shown on your Mac, iPad or terminal"))
          .font(.callout.weight(.medium))
          .multilineTextAlignment(.center)
          .padding(.horizontal, 18)
          .padding(.vertical, 12)
          .background(.regularMaterial, in: Capsule())
          .padding(.horizontal, 24)
          .padding(.bottom, 32)
          .animation(.default, value: scanHint)
      }
    case .notDetermined:
      Color.black.ignoresSafeArea()
    case .denied:
      ContentUnavailableView {
        Label("Camera Access Needed", systemImage: "camera")
      } description: {
        Text("Allow camera access for Inline in Settings to scan sign-in codes.")
      } actions: {
        Button("Open Settings") {
          if let url = URL(string: UIApplication.openSettingsURLString) {
            UIApplication.shared.open(url)
          }
        }
        Button("Paste Link", action: paste)
      }
    case .unsupported:
      ContentUnavailableView {
        Label("Can't Scan Codes", systemImage: "qrcode.viewfinder")
      } description: {
        Text("This device can't scan codes. Copy the sign-in link from the other device and paste it here.")
      } actions: {
        Button("Paste Link", action: paste)
      }
    }
  }

  private func scanned(_ text: String) {
    guard approval == nil else { return }
    guard let link = DeviceLoginLink.parse(text) else {
      scanHint = String(localized: "That isn't an Inline sign-in code.")
      return
    }
    UINotificationFeedbackGenerator().notificationOccurred(.success)
    show(link, pasted: false)
  }

  private func paste() {
    guard let text = UIPasteboard.general.string, let link = DeviceLoginLink.parse(text) else {
      ToastManager.shared.showToast(
        "No sign-in link to paste",
        description: "Copy the link shown on the other device first.",
        type: .error,
        systemImage: "doc.on.clipboard"
      )
      return
    }
    show(link, pasted: true)
  }

  /// A pasted link only works when that device is on the same network.
  private func show(_ link: String, pasted: Bool) {
    let approval = DeviceLoginApproval(link: link, pasted: pasted)
    self.approval = approval
    Task { await approval.load(realtime: realtimeV2) }
  }

  private func approve() {
    guard let approval, let request = approval.request else { return }
    Task {
      // Face ID was asked before the scanner opened.
      guard let sessionId = await approval.approve(realtime: realtimeV2, confirmOwner: false) else { return }
      onApproved(request, sessionId)
      dismiss()
    }
  }

  /// Nothing is sent: the request expires on its own.
  private func decline() {
    approval?.decline()
    dismiss()
  }

  private func cancel() {
    dismiss()
  }
}

private enum CameraAccess {
  case ready
  case notDetermined
  case denied
  case unsupported

  @MainActor
  static var current: CameraAccess {
    guard DataScannerViewController.isSupported else { return .unsupported }
    switch AVCaptureDevice.authorizationStatus(for: .video) {
    case .notDetermined: return .notDetermined
    case .authorized: return DataScannerViewController.isAvailable ? .ready : .denied
    case .denied, .restricted: return .denied
    @unknown default: return .denied
    }
  }
}

private struct LoginCodeScanner: UIViewControllerRepresentable {
  let onCode: (String) -> Void

  func makeCoordinator() -> Coordinator {
    Coordinator(onCode: onCode)
  }

  func makeUIViewController(context: Context) -> DataScannerViewController {
    let scanner = DataScannerViewController(
      recognizedDataTypes: [.barcode(symbologies: [.qr])],
      qualityLevel: .balanced,
      recognizesMultipleItems: false,
      isHighFrameRateTrackingEnabled: false,
      isPinchToZoomEnabled: true,
      isGuidanceEnabled: true,
      isHighlightingEnabled: true
    )
    scanner.delegate = context.coordinator
    do {
      try scanner.startScanning()
    } catch {
      Log.scoped("LinkDevice").error("Could not start the code scanner", error: error)
    }
    return scanner
  }

  func updateUIViewController(_: DataScannerViewController, context: Context) {
    context.coordinator.onCode = onCode
  }

  static func dismantleUIViewController(_ scanner: DataScannerViewController, coordinator _: Coordinator) {
    scanner.stopScanning()
  }

  @MainActor
  final class Coordinator: NSObject, DataScannerViewControllerDelegate {
    var onCode: (String) -> Void

    init(onCode: @escaping (String) -> Void) {
      self.onCode = onCode
    }

    func dataScanner(
      _: DataScannerViewController,
      didAdd addedItems: [RecognizedItem],
      allItems _: [RecognizedItem]
    ) {
      for item in addedItems {
        if case let .barcode(barcode) = item, let payload = barcode.payloadStringValue {
          onCode(payload)
          return
        }
      }
    }
  }
}
