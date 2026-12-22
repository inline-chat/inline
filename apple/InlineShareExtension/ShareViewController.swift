import InlineIntents
import InlineShare
import InlineSharedSnapshot
import Intents
import Logger
import SwiftUI
import UIKit

final class ShareViewController: UIViewController {
  private let log = Log.scoped("ShareViewController")
  private let shared = BridgeManager.shared.loadSharedData()?.shareExtensionData
  private lazy var model = ShareModel(uploadsBeforeSend: shared?.uploadsBeforeSend ?? true)
  private var hasEnded = false

  override func viewDidLoad() {
    super.viewDidLoad()
    view.backgroundColor = .systemBackground

    // Opened from a chat the share sheet suggests.
    let suggested = (extensionContext?.intent as? INSendMessageIntent)?.conversationIdentifier
    let hostingController = UIHostingController(rootView: ShareView(
      model: model,
      chats: shared.map { ShareChats($0, suggestedConversation: suggested) },
      suggestedConversation: suggested,
      onSend: { [weak self] in self?.send($0) },
      onCancel: { [weak self] in self?.cancel() }
    ))
    hostingController.view.backgroundColor = .clear
    addChild(hostingController)
    view.addSubview(hostingController.view)
    hostingController.didMove(toParent: self)
    hostingController.view.translatesAutoresizingMaskIntoConstraints = false
    NSLayoutConstraint.activate([
      hostingController.view.topAnchor.constraint(equalTo: view.topAnchor),
      hostingController.view.leadingAnchor.constraint(equalTo: view.leadingAnchor),
      hostingController.view.trailingAnchor.constraint(equalTo: view.trailingAnchor),
      hostingController.view.bottomAnchor.constraint(equalTo: view.bottomAnchor),
    ])

    if shared != nil {
      model.open(extensionContext?.inputItems as? [NSExtensionItem] ?? [])
    } else {
      // Without chats there is nowhere to send it.
      Task { await model.checkSignIn() }
    }
  }

  override func viewDidDisappear(_ animated: Bool) {
    super.viewDidDisappear(animated)
    // Swiped away. Nothing else ends the request then. What was already being sent goes on, and
    // ends it when it is done.
    if presentedViewController == nil, model.phase == .choosing { cancel() }
  }

  private func send(_ request: ShareView.SendRequest) {
    Task {
      // Swiping down no longer closes the sheet; Cancel still does.
      isModalInPresentation = true
      let delivered = await model.send(
        caption: request.caption, to: request.chats, withoutFailedFile: request.withoutFailedFile
      )
      isModalInPresentation = false
      donate(request.chats.filter { delivered.contains($0.id) })
      request.onDelivered(delivered)
      if model.phase == .sent {
        // Long enough to see that it was sent.
        try? await Task.sleep(for: .milliseconds(500))
        complete()
      } else if view.window == nil {
        cancel()
      }
    }
  }

  private func complete() {
    guard !hasEnded else { return }
    hasEnded = true
    model.end()
    extensionContext?.completeRequest(returningItems: [], completionHandler: nil)
  }

  private func cancel() {
    guard !hasEnded else { return }
    hasEnded = true
    model.end()
    extensionContext?.cancelRequest(withError: CocoaError(.userCancelled))
  }

  /// Teaches the share sheet which chats to suggest.
  private func donate(_ chats: [SharedChat]) {
    let users = shared?.users ?? []
    for chat in chats {
      Task.detached(priority: .utility) { [log] in
        do {
          try await InlineMessageIntentDonation.donate(chat.intentDonationRequest(users: users, direction: .outgoing))
        } catch {
          log.warning("Couldn't donate a sent message: \(error)")
        }
      }
    }
  }
}
