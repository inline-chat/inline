// Lays out the send journey's rendered frames (`--send-anim-frames`, `*-fNNN.png`) as one strip: cropped to the
// bottom of the window and a horizontal range, labelled with each frame's time after Return.
//
//   swiftc -O montage.swift -o montage
//   montage <out.png> <columns> <x0 fraction> <x1 fraction> <bottom fraction> <frame.png>...
import AppKit

let args = CommandLine.arguments
guard args.count > 6, let columns = Int(args[2]), let x0 = Double(args[3]), let x1 = Double(args[4]),
      let bottom = Double(args[5])
else {
  print("usage: montage <out.png> <columns> <x0> <x1> <bottom> <frame.png>...")
  exit(2)
}
let paths = args.dropFirst(6).sorted()
var tiles: [(CGImage, String)] = []
for path in paths {
  guard let source = NSImage(contentsOfFile: path)?.cgImage(forProposedRect: nil, context: nil, hints: nil) else { continue }
  let w = Double(source.width), h = Double(source.height)
  let crop = CGRect(x: w * x0, y: h * (1 - bottom), width: w * (x1 - x0), height: h * bottom)
  guard let tile = source.cropping(to: crop) else { continue }
  let name = (path as NSString).lastPathComponent
  let ms = name.range(of: #"-f(\d+)\.png$"#, options: .regularExpression)
    .map { String(name[$0].dropFirst(2).dropLast(4)) }.flatMap(Int.init) ?? 0
  tiles.append((tile, "\(ms) ms"))
}
guard let first = tiles.first?.0 else {
  print("no frames")
  exit(1)
}
let tileW = first.width, tileH = first.height, labelH = 26
let cols = min(columns, tiles.count), rows = (tiles.count + cols - 1) / cols
let context = CGContext(
  data: nil, width: tileW * cols, height: (tileH + labelH) * rows, bitsPerComponent: 8, bytesPerRow: 0,
  space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
)!
context.setFillColor(NSColor.white.cgColor)
context.fill(CGRect(x: 0, y: 0, width: context.width, height: context.height))
NSGraphicsContext.current = NSGraphicsContext(cgContext: context, flipped: false)
for (i, (image, label)) in tiles.enumerated() {
  let column = i % cols, row = i / cols
  let y = context.height - (row + 1) * (tileH + labelH)
  context.draw(image, in: CGRect(x: column * tileW, y: y, width: tileW, height: tileH))
  (label as NSString).draw(
    at: NSPoint(x: column * tileW + 8, y: y + tileH + 5),
    withAttributes: [.font: NSFont.monospacedSystemFont(ofSize: 14, weight: .medium), .foregroundColor: NSColor.black]
  )
  context.setStrokeColor(NSColor.lightGray.cgColor)
  context.stroke(CGRect(x: column * tileW, y: y, width: tileW, height: tileH))
}
try! NSBitmapImageRep(cgImage: context.makeImage()!).representation(using: .png, properties: [:])!
  .write(to: URL(fileURLWithPath: args[1]))
print("wrote \(args[1]) (\(tiles.count) frames)")
