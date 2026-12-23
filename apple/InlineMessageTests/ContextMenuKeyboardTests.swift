@testable import InlineIOS
@testable import InlineKit
import InlineIOSUI
import InlineTheme
import Testing
import UIKit
import Vision

/// UIKit's message menu (`TimelineMessageMenu`'s system path) on the timeline list, and how the list's bottom
/// inset waits for the keyboard around it.
@Suite("Message context-menu keyboard lifecycle", .serialized)
@MainActor
struct ContextMenuKeyboardTests {
  @Test("More reactions retains the menu and restores its window after selection dismissal", arguments: [false, true])
  func reactionSheetKeepsNativeMenu(endMenuWhilePickerOpen: Bool) async throws {
    let fixture = try await makeFixture()
    defer { fixture.close() }
    fixture.window.makeKeyAndVisible()
    let view = fixture.view
    let row = try fixture.lowestBubbleRow()
    let interaction = try #require(fixture.menuInteraction)
    try presentSystemMenu(interaction, at: fixture.menuPoint(row))
    defer { interaction.dismissMenu() }
    try await Task.sleep(for: .seconds(1))
    #expect(view.isContextMenuInteractionActive)
    let plus = try #require(descendants(fixture.window).compactMap { $0 as? UIButton }.first {
      $0.accessibilityIdentifier == "moreReactions"
    })
    let scene = try #require(fixture.window.windowScene)
    let originalWindows = Set(scene.windows.map(ObjectIdentifier.init))
    var menuDismissals = 0
    var restoredKeyWindow = false
    view.onContextMenuDidEnd = {
      menuDismissals += 1
      restoredKeyWindow = fixture.window.isKeyWindow
    }
    defer { view.onContextMenuDidEnd = nil }

    for attempt in 0 ..< 2 {
      let start = CACurrentMediaTime()
      plus.sendActions(for: .touchUpInside)
      let presentationMilliseconds = (CACurrentMediaTime() - start) * 1_000
      // Presentation must start in this event, without waiting for the menu's
      // dismissal animation or a delayed dispatch to the main queue.
      let overlay = try #require(scene.windows.first {
        !originalWindows.contains(ObjectIdentifier($0)) && !$0.isHidden
      })
      defer { overlay.isHidden = true }
      let presenter = try #require(overlay.rootViewController)
      let sheet = try #require(presenter.presentedViewController)
      Attachment.record(
        "Tap to presentation request: \(presentationMilliseconds) ms (excludes the native sheet animation).",
        named: "reaction-sheet-presentation-\(attempt).txt"
      )
      #expect(sheet.sheetPresentationController != nil)
      #expect(view.isContextMenuInteractionActive)
      #expect(menuDismissals == 0)
      try await Task.sleep(for: .seconds(1))
      if attempt == 0 {
        let image = UIGraphicsImageRenderer(size: fixture.window.bounds.size).image { _ in
          fixture.window.drawHierarchy(in: fixture.window.bounds, afterScreenUpdates: false)
          overlay.drawHierarchy(in: overlay.bounds, afterScreenUpdates: false)
        }
        Attachment.record(Array(try #require(image.pngData())), named: "reaction-sheet-over-menu.png")
      }
      #expect(overlay.isKeyWindow)
      let search = try #require(descendants(sheet.view).compactMap { $0 as? UISearchTextField }.first)
      #expect(search.becomeFirstResponder())
      try await Task.sleep(for: .milliseconds(400))
      #expect(view.isContextMenuInteractionActive)
      #expect(menuDismissals == 0)
      let selecting = endMenuWhilePickerOpen && attempt == 1
      if selecting {
        // Exercise the ordering caused by selecting an emoji without sending a
        // reaction to a real account: the menu ends before its picker sheet.
        interaction.dismissMenu()
        try await Task.sleep(for: .seconds(1))
        #expect(!view.isContextMenuInteractionActive)
        #expect(menuDismissals == 1)
        #expect(!restoredKeyWindow)
      }
      await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
        presenter.dismiss(animated: false) { continuation.resume() }
      }
      #expect(overlay.isHidden)
      #expect(overlay.rootViewController == nil)
      #expect(fixture.window.isKeyWindow)
      #expect(view.isContextMenuInteractionActive == !selecting)
      #expect(menuDismissals == (selecting ? 2 : 0))
      if selecting { #expect(restoredKeyWindow) }
    }
  }

  @Test("Native menu displays the bubble before and after arrivals", arguments: [false, true])
  func nativePresentation(outgoing: Bool) async throws {
    try await checkNativePresentation(outgoing: outgoing)
  }

  @Test("Long messages retain the full image in the shaped native preview")
  func longNativePresentation() async throws {
    try await checkNativePresentation(outgoing: true, repetitions: 60)
  }

  private func checkNativePresentation(outgoing: Bool, repetitions: Int = 3) async throws {
    let fixture = try await makeFixture(outgoing: outgoing, repetitions: repetitions)
    defer { fixture.close() }
    fixture.window.makeKeyAndVisible()
    let list = fixture.list
    let row = try fixture.lowestBubbleRow()
    let messageView = try #require(row.shownMessageView)
    let source = messageView.bubbleContentView
    // The menu shapes both its lift and its bitmap by the bubble's outline, tail included.
    let expectedBubblePath = messageView.bubbleView.visiblePath().cgPath
    let interaction = try #require(fixture.menuInteraction)
    let opening = OpeningPreviewObserver(window: fixture.window)
    let displayLink = CADisplayLink(target: opening, selector: #selector(OpeningPreviewObserver.tick))
    displayLink.add(to: .main, forMode: .common)
    defer { displayLink.invalidate() }
    try presentSystemMenu(interaction, at: fixture.menuPoint(row))
    try await Task.sleep(for: .seconds(1))
    displayLink.invalidate()
    #expect(!opening.frames.isEmpty)
    for frame in opening.frames {
      #expect(frame.unmasked)
      let visiblePath = try #require(frame.visiblePath)
      let displayedPath = try #require(frame.displayedPath)
      // A rounded rectangle has no tail subpath. Inspect every opening frame,
      // including the presentation layer while UIKit's animation is running.
      let expected = normalizedElements(expectedBubblePath)
      for path in [visiblePath, displayedPath] {
        let displayed = normalizedElements(path)
        #expect(displayed.count == expected.count)
        for (actual, target) in zip(displayed, expected) {
          #expect(actual.0 == target.0)
          for (point, expectedPoint) in zip(actual.1, target.1) {
            #expect(abs(point.x - expectedPoint.x) < 0.001)
            #expect(abs(point.y - expectedPoint.y) < 0.001)
          }
        }
      }
    }
    #expect(fixture.view.isContextMenuInteractionActive)
    #expect(source.isHidden)
    let platter = try #require(descendants(fixture.window).first {
      String(describing: type(of: $0)) == "_UIContentPlatterView"
    })
    let expanded = try #require(platter.value(forKey: "expandedPreview") as? UITargetedPreview)
    #expect(expanded.value(forKey: "prefersUnmaskedPlatterStyle") as? Bool == true)
    let mask = try #require(expanded.parameters.visiblePath)
    #expect(mask.bounds.width > 0)
    if repetitions > 3 {
      let image = try #require((expanded.view as? UIImageView)?.image)
      #expect(image.size.height > fixture.window.bounds.height)
    }
    #expect(expanded.view.bounds.contains(mask.bounds))
    // Check UIKit's rendered mask before any snapshot or gesture can refresh it.
    let shapeLayer = try #require(platter.value(forKey: "shapeLayer") as? CAShapeLayer)
    let renderedPath = try #require(shapeLayer.path)
    // UIKit fits the outline into pixel-rounded platter bounds. Compare the
    // normalized segments so that rounding cannot hide a missing tail or mask.
    let renderedElements = normalizedElements(renderedPath)
    let expectedElements = normalizedElements(mask.cgPath)
    #expect(renderedElements.count == expectedElements.count)
    for (rendered, expected) in zip(renderedElements, expectedElements) {
      #expect(rendered.0 == expected.0)
      for (actual, target) in zip(rendered.1, expected.1) {
        #expect(abs(actual.x - target.x) < 0.000_001)
        #expect(abs(actual.y - target.y) < 0.000_001)
      }
    }
    func capture(_ label: String) async throws {
      // The native preview uses a render-server replica. Capture the window,
      // then crop it; drawing the platter by itself cannot render that replica.
      // Hide list pixels so OCR cannot mistake the original row for the preview.
      let opacity = list.layer.opacity
      list.layer.opacity = 0
      defer { list.layer.opacity = opacity }
      // Let the render server hide the list before capturing its pixels. The
      // opening-frame assertions above run before this extra render transaction.
      try await Task.sleep(for: .milliseconds(50))
      let screen = UIGraphicsImageRenderer(size: fixture.window.bounds.size).image { _ in
        fixture.window.drawHierarchy(in: fixture.window.bounds, afterScreenUpdates: false)
      }
      let rect = platter.convert(platter.bounds, to: fixture.window)
        .applying(CGAffineTransform(scaleX: screen.scale, y: screen.scale))
      let pixels = try #require(screen.cgImage?.cropping(to: rect))
      let image = UIImage(cgImage: pixels, scale: screen.scale, orientation: .up)
      Attachment.record(Array(try #require(image.pngData())), named: "platter-\(outgoing)-\(label).png")
      let recognition = VNRecognizeTextRequest()
      recognition.recognitionLevel = .accurate
      try VNImageRequestHandler(cgImage: pixels).perform([recognition])
      let text = recognition.results?.compactMap { $0.topCandidates(1).first?.string }.joined(separator: " ") ?? ""
      #expect(text.contains("Keyboard lifecycle regression"))
      Attachment.record(Array(try #require(screen.pngData())), named: "menu-\(outgoing)-\(label).png")
    }
    try await capture("before")
    let count = fixture.displayedMessageCount
    _ = try fixture.addMessage(id: 31)
    try await fixture.settle()
    #expect(fixture.displayedMessageCount == count + 1)
    #expect(fixture.view.isContextMenuInteractionActive)
    try await capture("after")
    interaction.dismissMenu()
    // Wait for UIKit's completion rather than assuming a fixed spring duration.
    for _ in 0 ..< 60 {
      if !fixture.view.isContextMenuInteractionActive { break }
      try await Task.sleep(for: .milliseconds(50))
    }
    #expect(!fixture.view.isContextMenuInteractionActive)
    // Arrivals can move the original row offscreen. Validate the live rows;
    // a row placed again takes the menu's state afresh.
    for visibleRow in fixture.visibleCells {
      #expect(!visibleRow.isMenuSourceHidden)
      #expect(visibleRow.shownMessageView?.bubbleContentView.isHidden != true)
    }
  }

  @Test("Expanded preview shaping leaves ordinary previews unchanged")
  func leavesOrdinaryPreviewsUnchanged() async throws {
    let fixture = try await makeFixture()
    defer { fixture.close() }
    let bounds = CGRect(x: 0, y: 0, width: 100, height: 60)
    let image = UIGraphicsImageRenderer(size: bounds.size).image { context in
      UIColor.systemBlue.setFill()
      context.fill(bounds)
    }
    _ = MessageContextMenuPreviewView(image: image, visiblePath: UIBezierPath(rect: bounds))
    let platterType = try #require(NSClassFromString("_UIContentPlatterView") as? UIView.Type)
    let platter = platterType.init()
    let preview = UITargetedPreview(
      view: UIImageView(image: image),
      parameters: UIPreviewParameters(),
      target: UIPreviewTarget(container: fixture.window, center: fixture.window.center)
    )
    platter.setValue(preview, forKey: "expandedPreview")
    #expect((platter.value(forKey: "expandedPreview") as? UITargetedPreview) === preview)
    platter.setValue(nil, forKey: "expandedPreview")
    #expect(platter.value(forKey: "expandedPreview") == nil)
  }

  @MainActor
  private final class OpeningPreviewObserver: NSObject {
    struct Frame {
      let unmasked: Bool
      let visiblePath: CGPath?
      let displayedPath: CGPath?
    }

    weak var window: UIWindow?
    var frames: [Frame] = []

    init(window: UIWindow) {
      self.window = window
    }

    @objc func tick() {
      guard let window else { return }
      func findPlatter(_ view: UIView) -> UIView? {
        if String(describing: type(of: view)) == "_UIContentPlatterView" { return view }
        return view.subviews.lazy.compactMap(findPlatter).first
      }
      guard let platter = findPlatter(window),
            let expanded = platter.value(forKey: "expandedPreview") as? UITargetedPreview,
            let layer = platter.value(forKey: "shapeLayer") as? CAShapeLayer,
            !layer.bounds.isEmpty else { return }
      frames.append(Frame(
        unmasked: expanded.value(forKey: "prefersUnmaskedPlatterStyle") as? Bool == true,
        visiblePath: expanded.parameters.visiblePath?.cgPath,
        displayedPath: (layer.presentation() ?? layer).path
      ))
    }
  }

  @Test("The bitmap preview preserves both tails without a rounded rectangular mask", arguments: [false, true])
  func preservesTailExtent(outgoing: Bool) async throws {
    let fixture = try await makeFixture(outgoing: outgoing)
    defer { fixture.close() }
    let row = try fixture.lowestBubbleRow()
    let id = try #require(fixture.id(of: row))
    let messageView = try #require(row.shownMessageView)
    messageView.layoutIfNeeded()
    let extent = messageView.bubbleContentView.bounds.union(messageView.bubbleView.visiblePath().bounds)
    let configuration = try #require(fixture.menuConfiguration(row))
    // The menu takes its bitmap with the configuration and lifts it once the row is gone.
    try scrollAway(from: id, in: fixture)
    let preview = try #require(fixture.highlightPreview(configuration))
    let bitmap = try #require((preview.view as? UIImageView)?.image)
    let visiblePath = try #require(preview.parameters.visiblePath)
    let pixel = 1 / fixture.window.traitCollection.displayScale
    #expect(preview.view.bounds.width >= extent.width)
    #expect(preview.view.bounds.height >= extent.height)
    #expect(preview.view.bounds.width - extent.width < 2 * pixel + 0.001)
    #expect(preview.view.bounds.height - extent.height < 2 * pixel + 0.001)
    #expect(preview.view.bounds.contains(visiblePath.bounds))
    #expect(bitmap.size == preview.view.bounds.size)
    #expect(preview.value(forKey: "prefersUnmaskedPlatterStyle") as? Bool == true)
    Attachment.record(Array(try #require(bitmap.pngData())), named: outgoing ? "trailing-tail.png" : "leading-tail.png")
    fixture.endMenu(configuration, animator: nil)
  }

  @Test("Menu captures visible pixels before UIKit hides the source")
  func capturesBeforeHighlight() async throws {
    let fixture = try await makeFixture()
    defer { fixture.close() }
    let row = try fixture.lowestBubbleRow()
    let id = try #require(fixture.id(of: row))
    let source = try #require(row.shownMessageView?.bubbleContentView)
    let configuration = try #require(fixture.menuConfiguration(row))
    // UIKit may suppress the source while preparing the lifted presentation.
    // Capture must already exist; producing PNG data alone does not prove pixels.
    let wasHidden = source.isHidden
    source.isHidden = true
    defer { source.isHidden = wasHidden }
    try scrollAway(from: id, in: fixture)
    let preview = try #require(fixture.highlightPreview(configuration))
    let image = try #require((preview.view as? UIImageView)?.image)
    let sample = try #require(image.sendAnimationVisibleAlphaSample())
    #expect(sample.coverage > 0.1)
    #expect(preview.view !== source)
    fixture.displayMenu(configuration)
    fixture.endMenu(configuration, animator: nil)
  }

  @Test("Native lift uses the touched bubble and restores it with dismissal")
  func highlightsTouchedBubble() async throws {
    let fixture = try await makeFixture()
    defer { fixture.close() }
    let row = try fixture.lowestBubbleRow()
    let bubble = try #require(row.shownMessageView?.bubbleContentView)
    let configuration = try #require(fixture.menuConfiguration(row))
    let highlight = try #require(fixture.highlightPreview(configuration))
    #expect(highlight.view === bubble)
    #expect(highlight.view.window === fixture.window)
    #expect(!bubble.isHidden)
    fixture.displayMenu(configuration)
    #expect(bubble.isHidden)
    let dismissal = try #require(fixture.dismissalPreview(configuration))
    #expect(dismissal.view === bubble)
    #expect(!bubble.isHidden)
    let animator = TimelineTestMenuAnimator()
    fixture.endMenu(configuration, animator: animator)
    #expect(!bubble.isHidden)
    animator.animate()
    // The source must be back while UIKit finishes the interaction; waiting
    // for completion leaves a visible hole after the menu has disappeared.
    #expect(!bubble.isHidden)
    #expect(fixture.view.isContextMenuInteractionActive)
    animator.complete()
    #expect(!bubble.isHidden)
    #expect(!fixture.view.isContextMenuInteractionActive)
  }

  @Test("Arrivals stay visible under the menu, which returns to the held bubble", arguments: [false, true])
  func arrivalsWhileHoldingMenu(animated: Bool) async throws {
    let fixture = try await makeFixture()
    defer { fixture.close() }
    let row = try fixture.lowestBubbleRow()
    let message = try #require(row.message)
    let originalCount = fixture.displayedMessageCount
    let configuration = try fixture.beginMenu(row)
    #expect(row.shownMessageView?.bubbleContentView.isHidden == true)

    let first = try fixture.addMessage(id: 31)
    try await fixture.settle()
    #expect(fixture.model.messagesByID[first.id] != nil)
    #expect(fixture.displayedMessageCount == originalCount + 1)
    #expect(fixture.visibleCells.contains { $0.message?.id == first.id })

    let currentRow = try #require(fixture.row(for: message))
    let currentBubble = try #require(currentRow.shownMessageView?.bubbleContentView)
    #expect(currentBubble.isHidden)
    let arrivingRow = try #require(fixture.row(for: first))
    #expect(arrivingRow.shownMessageView?.bubbleContentView.isHidden == false)
    let dismissal = try #require(fixture.dismissalPreview(configuration))
    #expect(dismissal.view === currentBubble)
    let expectedCenter = currentBubble.convert(
      CGPoint(x: currentBubble.bounds.midX, y: currentBubble.bounds.midY), to: fixture.window
    )
    let pixel = 1 / fixture.window.traitCollection.displayScale
    #expect(abs(dismissal.target.center.x - expectedCenter.x) <= pixel)
    #expect(abs(dismissal.target.center.y - expectedCenter.y) <= pixel)

    let animator = animated ? TimelineTestMenuAnimator() : nil
    fixture.endMenu(configuration, animator: animator)
    animator?.animate()
    if animated {
      #expect(!currentBubble.isHidden)
      // A new day exercises a day separator arriving during dismissal too.
      _ = try fixture.addMessage(id: 32, nextDay: true)
      try await fixture.settle()
      #expect(fixture.displayedMessageCount == originalCount + 2)
    }
    animator?.complete()
    try await fixture.settle()
    #expect(fixture.displayedMessageCount == originalCount + (animated ? 2 : 1))
    #expect(!fixture.view.isContextMenuInteractionActive)
    let restoredRow = try #require(fixture.row(for: message))
    #expect(restoredRow.shownMessageView?.bubbleContentView.isHidden == false)
  }

  @Test("Edits, arrivals and deletions under an open menu reach the rows")
  func liveUpdatesUnderMenu() async throws {
    let fixture = try await makeFixture()
    defer { fixture.close() }
    let row = try fixture.lowestBubbleRow()
    var edited = try #require(row.message)
    let originalCount = fixture.displayedMessageCount
    let configuration = try fixture.beginMenu(row)
    let inserted = try fixture.addMessage(id: 31)
    edited.message.text = "Updated while the menu is open."
    fixture.update(edited)
    try await fixture.settle()
    fixture.delete(inserted)
    try await fixture.settle(milliseconds: 600)
    #expect(fixture.view.isContextMenuInteractionActive)
    #expect(fixture.displayedMessageCount == originalCount)
    #expect(fixture.model.messagesByID[inserted.id] == nil)
    let updatedRow = try #require(fixture.row(for: edited))
    #expect(updatedRow.message?.displayText == edited.displayText)
    #expect(updatedRow.shownMessageView?.bubbleContentView.isHidden == true)
    let dismissal = try #require(fixture.dismissalPreview(configuration))
    #expect(dismissal.view === updatedRow.shownMessageView?.bubbleContentView)
    fixture.endMenu(configuration, animator: nil)
    #expect(updatedRow.shownMessageView?.bubbleContentView.isHidden == false)
  }

  @Test("Deleting the menu message does not return the menu to a different row")
  func deletingPreviewedMessage() async throws {
    let fixture = try await makeFixture()
    defer { fixture.close() }
    let row = try fixture.lowestBubbleRow()
    let message = try #require(row.message)
    let originalCount = fixture.displayedMessageCount
    let configuration = try fixture.beginMenu(row)
    fixture.delete(message)
    try await fixture.settle(milliseconds: 600)
    #expect(fixture.displayedMessageCount == originalCount - 1)
    #expect(fixture.row(for: message) == nil)
    let dismissal = fixture.dismissalPreview(configuration)
    #expect(dismissal == nil)
    #expect(fixture.visibleCells.allSatisfy { $0.shownMessageView?.bubbleContentView.isHidden != true })
    fixture.endMenu(configuration, animator: nil)
  }

  @Test("Reusing a menu source row restores its original bubble")
  func restoresReusedSource() async throws {
    let fixture = try await makeFixture()
    defer { fixture.close() }
    let row = try fixture.lowestBubbleRow()
    let configuration = try fixture.beginMenu(row)
    let bubble = try #require(row.shownMessageView?.bubbleContentView)
    #expect(bubble.isHidden)
    row.prepareForReuse()
    #expect(!row.isMenuSourceHidden)
    #expect(!bubble.isHidden)
    fixture.endMenu(configuration, animator: nil)
  }

  @Test("Dismissal replays a hidden keyboard at completion", arguments: [false, true])
  func replaysDeferredInsets(animated: Bool) async throws {
    let fixture = try await makeFixture()
    defer { fixture.close() }
    let closedInset = bottomInset(fixture)
    fixture.composeArea(300)
    #expect(abs(bottomInset(fixture) - closedInset - 300) < 0.5)
    let openInset = bottomInset(fixture)
    let configuration = try fixture.beginMenu(fixture.lowestBubbleRow())
    fixture.composeArea(0)
    // The menu drew over the keyboard: the list keeps its place under it.
    #expect(bottomInset(fixture) == openInset)

    let animator = animated ? TimelineTestMenuAnimator() : nil
    fixture.endMenu(configuration, animator: animator)
    animator?.animate()
    #expect(fixture.view.isContextMenuInteractionActive == animated)
    #expect(bottomInset(fixture) == (animated ? openInset : closedInset))
    animator?.complete()
    #expect(!fixture.view.isContextMenuInteractionActive)
    #expect(abs(bottomInset(fixture) - closedInset) < 0.5)
    #expect(fixture.list.layout.isAtBottom)
  }

  @Test("Keyboard returning during dismissal preserves the message position")
  func restoresKeyboardWithoutScrolling() async throws {
    let fixture = try await makeFixture()
    defer { fixture.close() }
    fixture.composeArea(300)
    let openInset = bottomInset(fixture)
    fixture.scroll(by: 20)
    let place = try #require(fixture.readingPlace)
    let configuration = try fixture.beginMenu(fixture.lowestBubbleRow())
    fixture.composeArea(0)
    try expectPlace(place, in: fixture)
    let animator = TimelineTestMenuAnimator()
    fixture.endMenu(configuration, animator: animator)
    animator.animate()
    fixture.composeArea(300)
    animator.complete()
    try expectPlace(place, in: fixture)
    #expect(abs(bottomInset(fixture) - openInset) < 0.5)
  }

  @Test("A compose change after menu completion restores the original viewport")
  func delayedKeyboardRestoration() async throws {
    let fixture = try await makeFixture()
    defer { fixture.close() }
    let view = fixture.view
    fixture.composeArea(300)
    fixture.scroll(by: 20)
    let place = try #require(fixture.readingPlace)
    view.onContextMenuDidEnd = { view.preserveContextMenuViewportForKeyboardRestoration() }
    defer { view.onContextMenuDidEnd = nil }
    let configuration = try fixture.beginMenu(fixture.lowestBubbleRow())
    fixture.composeArea(0)
    fixture.endMenu(configuration, animator: nil)
    #expect(!view.isContextMenuInteractionActive)
    // The container brings the composer back: the list waits for the keyboard instead of following its absence.
    try expectPlace(place, in: fixture)
    fixture.composeArea(300)
    try expectPlace(place, in: fixture)
  }

  @Test("Offscreen and floating keyboard frames do not reserve keyboard space")
  func ignoresNonDockedFrames() async throws {
    let fixture = try await makeFixture()
    defer { fixture.close() }
    let coordinator = KeyboardCoordinator(view: fixture.view)
    func keyboard(height: CGFloat, floating: Bool = false) {
      let viewport = fixture.view.convert(fixture.view.bounds, to: fixture.window)
      let frame = CGRect(
        x: viewport.minX, y: viewport.maxY - height - (floating ? 100 : 0),
        width: viewport.width, height: height == 0 ? 300 : height
      )
      NotificationCenter.default.post(
        name: UIResponder.keyboardWillChangeFrameNotification,
        object: nil,
        userInfo: [
          UIResponder.keyboardFrameEndUserInfoKey: fixture.window.convert(
            frame, to: fixture.window.windowScene!.screen.coordinateSpace
          ),
          UIResponder.keyboardAnimationDurationUserInfoKey: 0.0,
        ]
      )
    }
    keyboard(height: 300)
    #expect(abs(coordinator.height - 300) < 0.5)
    #expect(!coordinator.isFloating)
    keyboard(height: 300, floating: true)
    #expect(coordinator.height == 0)
    #expect(coordinator.isFloating)
    keyboard(height: 0)
    #expect(coordinator.height == 0)
    #expect(!coordinator.isFloating)
  }

  @Test("Menu viewport survives intermediate keyboard frames", arguments: [0.0, 20.0, 180.0])
  func intermediateKeyboardRestoration(distance: Double) async throws {
    let fixture = try await makeFixture()
    defer { fixture.close() }
    fixture.composeArea(300)
    if distance > 0 { fixture.scroll(by: distance) }
    let place = fixture.readingPlace
    let configuration = try fixture.beginMenu(fixture.lowestBubbleRow())
    fixture.composeArea(0)
    fixture.endMenu(configuration, animator: nil)
    // No explicit focus-restoration callback: UIKit can keep the composer focused.
    fixture.composeArea(80)
    fixture.composeArea(0)
    fixture.composeArea(300)
    if let place {
      try expectPlace(place, in: fixture)
    } else {
      #expect(fixture.list.layout.isAtBottom)
    }

    // Once settled, a later ordinary keyboard transition must not restore stale state.
    fixture.scroll(by: 200)
    let scrolled = try #require(fixture.readingPlace)
    fixture.composeArea(0)
    fixture.composeArea(300)
    try expectPlace(scrolled, in: fixture)
  }

  @Test("Late focus restoration keeps the viewport captured before menu dismissal")
  func focusRestorationAfterOffsetClamp() async throws {
    let fixture = try await makeFixture()
    defer { fixture.close() }
    let view = fixture.view
    fixture.composeArea(300)
    fixture.scrollToLatest()
    let openInset = bottomInset(fixture)
    let configuration = try fixture.beginMenu(fixture.lowestBubbleRow())
    fixture.composeArea(0)
    let animator = TimelineTestMenuAnimator()
    fixture.endMenu(configuration, animator: animator)
    animator.animate()
    // A layout pass may settle the list again before focus is restored.
    fixture.scrollToLatest()
    view.onContextMenuDidEnd = { view.preserveContextMenuViewportForKeyboardRestoration() }
    defer { view.onContextMenuDidEnd = nil }
    animator.complete()
    fixture.composeArea(100)
    #expect(bottomInset(fixture) == openInset)
    fixture.composeArea(300)
    #expect(bottomInset(fixture) == openInset)
    #expect(fixture.list.layout.isAtBottom)
  }

  @Test("Settled keyboard during menu dismissal restores before releasing the viewport")
  func keyboardSettlesBeforeMenuCompletion() async throws {
    let fixture = try await makeFixture()
    defer { fixture.close() }
    fixture.composeArea(300)
    fixture.scrollToLatest()
    let openInset = bottomInset(fixture)
    let configuration = try fixture.beginMenu(fixture.lowestBubbleRow())
    fixture.composeArea(0)
    let animator = TimelineTestMenuAnimator()
    fixture.endMenu(configuration, animator: animator)
    animator.animate()
    fixture.composeArea(80)
    fixture.composeArea(300)
    #expect(bottomInset(fixture) == openInset)
    animator.complete()
    #expect(abs(bottomInset(fixture) - openInset) < 0.5)
    #expect(fixture.list.layout.isAtBottom)
  }

  @Test("Last-message reaction resizing stays above the restored keyboard", arguments: [false, true])
  func reactionResizesDuringKeyboardRestoration(removing: Bool) async throws {
    let fixture = try await makeFixture()
    defer { fixture.close() }
    var message = try #require(fixture.newestMessage)
    let reactions = [FullReaction(reaction: Reaction(
      messageId: message.message.messageId, userId: 9_017, emoji: "❤️",
      date: message.message.date, chatId: message.message.chatId
    ))]
    message.reactions = removing ? reactions : []
    fixture.update(message, animated: false)
    try await fixture.settle()
    fixture.composeArea(300)
    fixture.scrollToLatest()
    let configuration = try fixture.beginMenu(fixture.lowestBubbleRow())
    fixture.composeArea(0)
    let animator = TimelineTestMenuAnimator()
    fixture.endMenu(configuration, animator: animator)
    animator.animate()
    message.reactions = removing ? [] : reactions
    fixture.update(message)
    try await fixture.settle()
    animator.complete()
    fixture.composeArea(80)
    fixture.composeArea(300)
    try await fixture.settle(milliseconds: 600)
    #expect(fixture.list.layout.isAtBottom)
    let row = try #require(fixture.row(for: message))
    #expect(row.message?.reactions == message.reactions)
    let frame = try #require(fixture.list.frame(for: .message(message.id)))
    #expect(frame.maxY <= fixture.list.layout.viewport.usableBottom + 0.5)
  }

  @Test("Reply navigation supersedes menu keyboard restoration", arguments: [false, true])
  func navigationAfterMenuWithoutKeyboardTransition(hideKeyboard: Bool) async throws {
    let fixture = try await makeFixture()
    defer { fixture.close() }
    let view = fixture.view
    fixture.composeArea(300)
    fixture.scrollToLatest()
    let configuration = try fixture.beginMenu(fixture.lowestBubbleRow())
    if hideKeyboard { fixture.composeArea(0) }
    fixture.endMenu(configuration, animator: nil)
    view.scrollToMessageWhenAvailable(10)
    try await Task.sleep(for: .milliseconds(600))
    view.layoutIfNeeded()
    let target = try #require(fixture.model.messages.first { $0.message.messageId == 10 })
    #expect(fixture.list.layout.visible.contains { $0.id == .message(target.id) })
    let navigated = try #require(fixture.list.layout.distanceToNewest)
    #expect(navigated > 100)
    // The keyboard coming back moves the reading row with the usable bottom; it does not restore the menu's place.
    fixture.composeArea(300)
    #expect(!fixture.list.layout.isAtBottom)
    let after = try #require(fixture.list.layout.distanceToNewest)
    #expect(abs(after - navigated) < 0.5)
  }

  @Test("Older-message viewport survives arrivals during menu keyboard restoration")
  func olderMessageAnchorSurvivesArrival() async throws {
    let fixture = try await makeFixture()
    defer { fixture.close() }
    fixture.composeArea(300)
    fixture.scroll(by: 250)
    let anchor = try #require(fixture.readingPlace)
    let configuration = try fixture.beginMenu(fixture.lowestBubbleRow())
    fixture.composeArea(0)
    _ = try fixture.addMessage(id: 31)
    try await fixture.settle()
    fixture.endMenu(configuration, animator: nil)
    fixture.composeArea(300)
    try await fixture.settle()
    let top = try #require(fixture.top(of: anchor.id))
    #expect(abs(top - anchor.top) < 1)
  }

  // MARK: - Helpers

  /// The timeline list over 30 text messages of one sender, oldest first.
  private func makeFixture(outgoing: Bool? = nil, repetitions: Int = 3) async throws -> TimelineTestList {
    let template = MessageTestFixtures.compactText()
    let rows = (1 ... 30).map { index -> FullMessage in
      var value = template
      value.message.globalId = 91_000 + Int64(index)
      value.message.messageId = Int64(index)
      value.message.chatId = 9_017
      value.message.peerThreadId = nil
      value.message.peerUserId = 9_017
      value.message.date = template.message.date.addingTimeInterval(Double(index))
      value.message.text = String(repeating: "Keyboard lifecycle regression. ", count: repetitions)
      if let outgoing { value.message.out = outgoing }
      return value
    }
    return try await TimelineTestList(peer: .user(id: 9_017), chatId: 9_017, rows: rows, style: .light)
  }

  /// Opens UIKit's real menu at a point in the list, as a long press does.
  private func presentSystemMenu(_ interaction: UIContextMenuInteraction, at point: CGPoint) throws {
    let selector = NSSelectorFromString("_presentMenuAtLocation:")
    let method = try #require(class_getInstanceMethod(type(of: interaction), selector))
    typealias PresentMenu = @convention(c) (AnyObject, Selector, CGPoint) -> Void
    let present = unsafeBitCast(method_getImplementation(method), to: PresentMenu.self)
    present(interaction, selector, point)
  }

  /// Moves the list to its oldest rows, so `id`'s row is no longer placed and the menu falls back to the
  /// bitmap it took with the configuration.
  private func scrollAway(from id: ChatRowID, in fixture: TimelineTestList) throws {
    let oldest = try #require(fixture.messageRowIDs.first)
    fixture.center(oldest)
    try #require(fixture.row(id) == nil)
  }

  private func bottomInset(_ fixture: TimelineTestList) -> CGFloat {
    fixture.list.layout.viewport.bottomInset
  }

  /// The list still rests on the same row, at the same distance from the viewport's top.
  private func expectPlace(_ place: (id: ChatRowID, top: CGFloat), in fixture: TimelineTestList) throws {
    let top = try #require(fixture.top(of: place.id))
    #expect(abs(top - place.top) < 0.5)
    #expect(!fixture.list.layout.isAtBottom)
  }

  private func descendants(_ view: UIView) -> [UIView] { [view] + view.subviews.flatMap(descendants) }

  private func normalizedElements(_ path: CGPath) -> [(CGPathElementType, [CGPoint])] {
    let bounds = path.boundingBoxOfPath
    var elements: [(CGPathElementType, [CGPoint])] = []
    path.applyWithBlock { pointer in
      let element = pointer.pointee
      let count: Int
      switch element.type {
        case .moveToPoint, .addLineToPoint: count = 1
        case .addQuadCurveToPoint: count = 2
        case .addCurveToPoint: count = 3
        case .closeSubpath: count = 0
        @unknown default: count = 0
      }
      let points = (0 ..< count).map { index in
        CGPoint(
          x: (element.points[index].x - bounds.minX) / bounds.width,
          y: (element.points[index].y - bounds.minY) / bounds.height
        )
      }
      elements.append((element.type, points))
    }
    return elements
  }
}
