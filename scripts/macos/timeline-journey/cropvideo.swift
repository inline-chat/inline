// Crops a journey window video (`Journey.record`) to a part of the window, as a smaller mp4 for review pages.
//
//   swiftc -O cropvideo.swift -o cropvideo
//   cropvideo <in.mov> <out.mp4> <x0 fraction> <x1 fraction> <bottom fraction> [scale]
import AVFoundation

let args = CommandLine.arguments
guard args.count >= 6, let x0 = Double(args[3]), let x1 = Double(args[4]), let bottom = Double(args[5]) else {
  print("usage: cropvideo <in.mov> <out.mp4> <x0 fraction> <x1 fraction> <bottom fraction> [scale]")
  exit(2)
}
let scale = args.count > 6 ? Double(args[6]) ?? 0.5 : 0.5
let asset = AVURLAsset(url: URL(fileURLWithPath: args[1]))
let out = URL(fileURLWithPath: args[2])
try? FileManager.default.removeItem(at: out)

let semaphore = DispatchSemaphore(value: 0)
Task {
  do {
    guard let track = try await asset.loadTracks(withMediaType: .video).first else {
      print("no video track")
      exit(1)
    }
    let size = try await track.load(.naturalSize)
    let duration = try await asset.load(.duration)
    let frameRate = try await track.load(.nominalFrameRate)
    let crop = CGRect(
      x: size.width * x0, y: size.height * (1 - bottom), width: size.width * (x1 - x0), height: size.height * bottom
    )
    // Even sizes for the encoder.
    let render = CGSize(width: (crop.width * scale / 2).rounded() * 2, height: (crop.height * scale / 2).rounded() * 2)
    let instruction = AVMutableVideoCompositionInstruction()
    instruction.timeRange = CMTimeRange(start: .zero, duration: duration)
    let layer = AVMutableVideoCompositionLayerInstruction(assetTrack: track)
    layer.setTransform(
      CGAffineTransform(translationX: -crop.minX, y: -crop.minY).concatenating(CGAffineTransform(scaleX: scale, y: scale)),
      at: .zero
    )
    instruction.layerInstructions = [layer]
    let composition = AVMutableVideoComposition()
    composition.renderSize = render
    composition.frameDuration = CMTime(value: 1, timescale: CMTimeScale(max(30, frameRate.rounded())))
    composition.instructions = [instruction]
    guard let export = AVAssetExportSession(asset: asset, presetName: AVAssetExportPresetHighestQuality) else {
      print("no export session")
      exit(1)
    }
    export.videoComposition = composition
    try await export.export(to: out, as: .mp4)
    print("wrote \(out.path) \(Int(render.width))x\(Int(render.height))")
  } catch {
    print("failed: \(error)")
    exit(1)
  }
  semaphore.signal()
}
semaphore.wait()
