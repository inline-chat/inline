import Testing
import UIKit
@testable import InlineIOS

/// The gallery's video scrubber. From iOS 26 the slider's thumb keeps moving after the finger
/// lifts; these send the events in that order and step the settling frames by hand.
@MainActor
@Suite("Media gallery scrubbing")
struct MediaGalleryScrubTests {
  private final class Recorder {
    var seeks: [(fraction: Double, exact: Bool)] = []
    var scrubbing: [Bool] = []
    var exactSeeks: [Double] { seeks.filter(\.exact).map(\.fraction) }
  }

  private func makeControls() -> (MediaGalleryVideoControls, Recorder) {
    let controls = MediaGalleryVideoControls()
    let recorder = Recorder()
    controls.onSeek = { recorder.seeks.append(($0, $1)) }
    controls.onScrubChange = { recorder.scrubbing.append($0) }
    controls.update(elapsed: 10, duration: 100, isPlaying: true, isMuted: true)
    return (controls, recorder)
  }

  private func move(_ controls: MediaGalleryVideoControls, to value: Float) {
    controls.slider.value = value
    controls.slider.sendActions(for: .valueChanged)
  }

  @Test("Lands where the thumb stops after the finger lifts, not where it was at the lift")
  func landsWhereTheThumbStops() {
    let (controls, recorder) = makeControls()
    controls.slider.sendActions(for: .touchDown)
    move(controls, to: 0.25)
    controls.slider.sendActions(for: .touchUpInside)
    #expect(recorder.exactSeeks.isEmpty)
    #expect(controls.isScrubbing)

    controls.settleFrame()
    controls.settleFrame()
    // The thumb is still on its way; the player's next update must not pull it back.
    move(controls, to: 0.375)
    controls.update(elapsed: 30, duration: 100, isPlaying: false, isMuted: true)
    #expect(controls.slider.value == 0.375)
    move(controls, to: 0.5)
    controls.settleFrame()
    controls.settleFrame()
    #expect(recorder.exactSeeks.isEmpty)

    controls.settleFrame()
    #expect(recorder.exactSeeks == [0.5])
    #expect(recorder.scrubbing == [true, false])
    #expect(!controls.isScrubbing)
    // Once it ended, the player drives the thumb again.
    controls.update(elapsed: 50, duration: 100, isPlaying: true, isMuted: true)
    #expect(controls.slider.value == 0.5)
  }

  @Test("A thumb that is not moving ends the scrub three frames after the lift")
  func stillThumbEndsSoon() {
    let (controls, recorder) = makeControls()
    controls.slider.sendActions(for: .touchDown)
    move(controls, to: 0.75)
    controls.slider.sendActions(for: .touchUpInside)
    for _ in 0 ..< 3 { controls.settleFrame() }
    #expect(recorder.exactSeeks == [0.75])
    #expect(recorder.scrubbing == [true, false])
  }

  @Test("Catching the thumb again before it stops continues the same scrub")
  func catchingAgainContinues() {
    let (controls, recorder) = makeControls()
    controls.slider.sendActions(for: .touchDown)
    move(controls, to: 0.125)
    controls.slider.sendActions(for: .touchUpInside)
    controls.settleFrame()

    controls.slider.sendActions(for: .touchDown)
    move(controls, to: 0.625)
    #expect(recorder.seeks.last?.fraction == 0.625)
    #expect(recorder.seeks.last?.exact == false)
    controls.slider.sendActions(for: .touchUpInside)
    for _ in 0 ..< 3 { controls.settleFrame() }

    #expect(recorder.exactSeeks == [0.625])
    // One scrub: the gallery pauses once and resumes once.
    #expect(recorder.scrubbing == [true, false])
  }

  @Test("Closing the gallery while the thumb settles still seeks where it is")
  func leavingTheWindowSeeks() {
    let window = UIWindow(frame: CGRect(x: 0, y: 0, width: 390, height: 200))
    let (controls, recorder) = makeControls()
    window.addSubview(controls)
    controls.slider.sendActions(for: .touchDown)
    move(controls, to: 0.875)
    controls.slider.sendActions(for: .touchUpInside)

    controls.removeFromSuperview()
    #expect(recorder.exactSeeks == [0.875])
    #expect(recorder.scrubbing == [true, false])
  }
}
