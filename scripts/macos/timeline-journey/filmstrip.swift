// Filmstrips from the journey's window videos (`Journey.record`): finds the first frame that moves in the bottom part
// of the window (the send), then lays out frames every `step` ms from a frame before it, cropped to the bottom part.
//
//   swiftc -O filmstrip.swift -o filmstrip
//   filmstrip <out.png> <step ms> <count> <bottom fraction> <video.mov>
import AVFoundation
import AppKit
import CoreImage

let args = CommandLine.arguments
guard args.count == 6, let step = Double(args[2]), let count = Int(args[3]), let fraction = Double(args[4]) else {
  print("usage: filmstrip <out.png> <step ms> <count> <bottom fraction> <video.mov>")
  exit(2)
}
let out = URL(fileURLWithPath: args[1])
let asset = AVURLAsset(url: URL(fileURLWithPath: args[5]))
let generator = AVAssetImageGenerator(asset: asset)
generator.requestedTimeToleranceBefore = .zero
generator.requestedTimeToleranceAfter = .zero
generator.appliesPreferredTrackTransform = true

func frame(at seconds: Double) -> CGImage? {
  try? generator.copyCGImage(at: CMTime(seconds: seconds, preferredTimescale: 600), actualTime: nil)
}

func crop(_ image: CGImage) -> CGImage? {
  let height = Int(Double(image.height) * fraction)
  return image.cropping(to: CGRect(x: 0, y: image.height - height, width: image.width, height: height))
}

/// Mean absolute difference of a downscaled grey copy.
func signature(_ image: CGImage) -> [UInt8] {
  let w = 96, h = 48
  var pixels = [UInt8](repeating: 0, count: w * h)
  let context = CGContext(
    data: &pixels, width: w, height: h, bitsPerComponent: 8, bytesPerRow: w, space: CGColorSpaceCreateDeviceGray(),
    bitmapInfo: CGImageAlphaInfo.none.rawValue
  )!
  context.interpolationQuality = .low
  context.draw(image, in: CGRect(x: 0, y: 0, width: w, height: h))
  return pixels
}

func difference(_ a: [UInt8], _ b: [UInt8]) -> Double {
  zip(a, b).reduce(0) { $0 + abs(Double($1.0) - Double($1.1)) } / Double(a.count)
}

let duration = asset.duration.seconds
guard duration > 0, let firstImage = frame(at: 0.05).flatMap(crop) else {
  print("no frames in \(args[5])")
  exit(1)
}
let base = signature(firstImage)
var start: Double?
var t = 0.05
while t < duration - 0.05 {
  if let image = frame(at: t).flatMap(crop), difference(signature(image), base) > 0.6 {
    start = t
    break
  }
  t += 1.0 / 60
}
guard let start else {
  print("no motion found in \(args[5])")
  exit(1)
}
print(String(format: "motion starts at %.3f s", start))

var tiles: [CGImage] = []
for i in 0 ..< count {
  let at = start - step / 1000 + Double(i) * step / 1000
  if let image = frame(at: at).flatMap(crop) { tiles.append(image) }
}
guard let tile = tiles.first else { exit(1) }
let scale = 0.5
let tileW = Int(Double(tile.width) * scale), tileH = Int(Double(tile.height) * scale)
let columns = min(4, tiles.count)
let rows = (tiles.count + columns - 1) / columns
let labelH = 28
let context = CGContext(
  data: nil, width: tileW * columns, height: (tileH + labelH) * rows, bitsPerComponent: 8, bytesPerRow: 0,
  space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
)!
context.setFillColor(NSColor.white.cgColor)
context.fill(CGRect(x: 0, y: 0, width: context.width, height: context.height))
NSGraphicsContext.current = NSGraphicsContext(cgContext: context, flipped: false)
for (i, image) in tiles.enumerated() {
  let column = i % columns, row = i / columns
  let y = context.height - (row + 1) * (tileH + labelH)
  context.draw(image, in: CGRect(x: column * tileW, y: y, width: tileW, height: tileH))
  let label = "\(Int((Double(i) - 1) * step)) ms" as NSString
  label.draw(
    at: NSPoint(x: column * tileW + 8, y: y + tileH + 6),
    withAttributes: [.font: NSFont.monospacedSystemFont(ofSize: 15, weight: .medium), .foregroundColor: NSColor.black]
  )
  context.setStrokeColor(NSColor.lightGray.cgColor)
  context.stroke(CGRect(x: column * tileW, y: y, width: tileW, height: tileH))
}
let rep = NSBitmapImageRep(cgImage: context.makeImage()!)
try rep.representation(using: .png, properties: [:])!.write(to: out)
print("wrote \(out.path) (\(tiles.count) frames)")
