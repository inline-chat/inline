import AVFoundation
import Foundation
import Testing

@testable import InlineKit
import WebMVideo

@Suite("Attachment media materializer")
struct AttachmentMediaMaterializerTests {
  @Test("keeps preferred rich media when preparation succeeds")
  func keepsPreferredMedia() async throws {
    let probe = FallbackProbe()

    let value = try await AttachmentMediaMaterializer.withBareFileFallback {
      "media"
    } fallback: { _ in
      await probe.recordFallback()
      return "file"
    }

    #expect(value == "media")
    #expect(await !probe.wasUsed)
  }

  @Test("uses a bare file when rich preparation fails")
  func fallsBackToBareFile() async throws {
    let value = try await AttachmentMediaMaterializer.withBareFileFallback {
      throw MaterializationStubError.preferred
    } fallback: { _ in
      "file"
    }

    #expect(value == "file")
  }

  @Test("cancellation never creates a fallback attachment")
  func cancellationDoesNotFallback() async {
    let probe = FallbackProbe()

    do {
      let _: String = try await AttachmentMediaMaterializer.withBareFileFallback {
        throw CancellationError()
      } fallback: { _ in
        await probe.recordFallback()
        return "file"
      }
      Issue.record("Expected cancellation")
    } catch is CancellationError {
      // Expected: cancellation must bypass fallback.
    } catch {
      Issue.record("Unexpected error: \(error)")
    }

    #expect(await !probe.wasUsed)
  }

  @Test("reports a terminal failure when media and file preparation both fail")
  func reportsTerminalFailure() async {
    do {
      _ = try await AttachmentMediaMaterializer.withBareFileFallback {
        throw MaterializationStubError.preferred
      } fallback: { _ in
        throw MaterializationStubError.fallback
      }
      Issue.record("Expected the fallback failure")
    } catch let error as MaterializationStubError {
      #expect(error == .fallback)
    } catch {
      Issue.record("Unexpected error: \(error)")
    }
  }
}

@Suite("Videos Apple can't open")
struct ForeignVideoMaterializerTests {
  @Test("a WebM goes as an MP4 video, and Send as Original sends the WebM")
  func convertsWebM() async throws {
    let source = sample("vp9-opus-stereo")
    let media = try await AttachmentMediaMaterializer.video(source, originalFileName: "Recording.webm")
    let original = OriginalMediaStore.original(for: media)

    guard case let .video(info) = media else {
      Issue.record("Expected a video, got \(media)")
      return
    }
    #expect(info.video.localPath?.hasSuffix(".mp4") == true)
    #expect(info.video.width == 160 && info.video.height == 120)
    #expect(info.video.duration == 2)
    #expect(original?.lastPathComponent == "Recording.webm")
    #expect(try Data(contentsOf: #require(original)) == Data(contentsOf: source))

    // Already in the form it is sent in: the upload only rewraps it.
    let file = try #require(media.localFileURL())
    #expect(await VideoCompressor.isH264(AVURLAsset(url: file)))

    // Switched to the WebM, it can switch back.
    let switched = try #require(try await media.switchedForOriginal())
    #expect(switched.isSentAsFile)
    #expect(switched.canSwitchOriginal)
    await switched.discardUnsent()
    await media.discardUnsent()
  }

  @Test("a WebM that can't be converted goes as the file it is", arguments: ["vp8-vorbis", "av1-opus"])
  func sendsUnsupportedWebMAsFile(name: String) async throws {
    let source = sample(name)
    let media = try await AttachmentMediaMaterializer.video(source)
    #expect(media.isSentAsFile)
    #expect(try Data(contentsOf: #require(media.localFileURL())) == Data(contentsOf: source))
    // Preparing it as a video again would fail the same way.
    #expect(!media.canSwitchOriginal)
    await media.discardUnsent()
  }

  @Test("a WebM sent as a file after its conversion stopped partway can switch back to a video")
  func keepsSwitchAfterInterruptedConversion() {
    #expect(AttachmentMediaMaterializer.refusesWebMAgain(WebMVideoConversionError.unsupportedVideo))
    #expect(AttachmentMediaMaterializer.refusesWebMAgain(WebMVideoConversionError.tooLarge))
    #expect(AttachmentMediaMaterializer.refusesWebMAgain(AttachmentSizeLimitError(maximumBytes: 1)))
    #expect(!AttachmentMediaMaterializer.refusesWebMAgain(WebMVideoConversionError.writerFailed))
    #expect(!AttachmentMediaMaterializer.refusesWebMAgain(TransferPreparationError.timedOut))
    #expect(!AttachmentMediaMaterializer.refusesWebMAgain(CocoaError(.fileWriteOutOfSpace)))
  }

  @Test("a WebM is read from a copy on iOS, which deletes a picked file after a minute")
  func outlivesPickedFile() async throws {
    let contents = try Data(contentsOf: sample("vp9-opus-stereo"))
    let picked = try write(contents, ext: "webm")
    let copy = try await AttachmentMediaMaterializer.withOwnCopy(of: picked) { copy in
      try FileManager.default.removeItem(at: picked)
      #expect(copy.lastPathComponent == picked.lastPathComponent)
      #expect(try Data(contentsOf: copy) == contents)
      return copy
    }
    #expect(!FileManager.default.fileExists(atPath: copy.deletingLastPathComponent().path))
  }

  @Test("FLV and WMV go as files, and so does a damaged WebM", arguments: [
    ("flv", [0x46, 0x4C, 0x56, 0x01]),
    ("wmv", [0x30, 0x26, 0xB2, 0x75, 0x8E, 0x66, 0xCF, 0x11]),
    ("webm", [0x1A, 0x45, 0xDF, 0xA3]),
  ] as [(String, [UInt8])])
  func sendsForeignFormatsAsFiles(ext: String, start: [UInt8]) async throws {
    let source = try write(Data(start + Array(repeating: 0, count: 64)), ext: ext)
    defer { try? FileManager.default.removeItem(at: source) }
    let media = try await AttachmentMediaMaterializer.video(source)
    #expect(media.isSentAsFile)
    await media.discardUnsent()
  }

  @Test("a damaged MOV still isn't sent, whatever its name says", arguments: ["mov", "webm"])
  func keepsRefusingUnreadableMovies(ext: String) async throws {
    let source = try write(Data([0, 0, 0, 0x14] + Array("ftypqt  ".utf8) + Array(repeating: 0, count: 64)), ext: ext)
    defer { try? FileManager.default.removeItem(at: source) }
    await #expect(throws: AttachmentMediaMaterializer.MaterializationError.self) {
      try await AttachmentMediaMaterializer.video(source)
    }
  }

  /// The converter's own samples, so the repository holds them once.
  private func sample(_ name: String) -> URL {
    URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
      .appendingPathComponent("WebMVideoTests/Samples/\(name).webm")
  }

  private func write(_ data: Data, ext: String) throws -> URL {
    let url = FileManager.default.temporaryDirectory.appendingPathComponent("foreign-\(UUID().uuidString).\(ext)")
    try data.write(to: url)
    return url
  }
}

private enum MaterializationStubError: Error, Equatable {
  case preferred
  case fallback
}

private actor FallbackProbe {
  private(set) var wasUsed = false

  func recordFallback() {
    wasUsed = true
  }
}
