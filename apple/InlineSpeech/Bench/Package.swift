// swift-tools-version: 6.2

// Local-only bench for on-device dictation models; the apps never link it.
// Qwen3-ASR (MLX, large dependency graph) is opt-in: `BENCH_QWEN=1 swift build -c release`.
import Foundation
import PackageDescription

let withQwen = ProcessInfo.processInfo.environment["BENCH_QWEN"] != nil

let package = Package(
  name: "InlineSpeechBench",
  platforms: [.macOS(.v15)],
  dependencies: [
    .package(name: "InlineSpeech", path: ".."),
  ] + (withQwen ? [.package(url: "https://github.com/soniqo/speech-swift.git", from: "0.0.30")] : []),
  targets: [
    .executableTarget(
      name: "InlineSpeechBench",
      dependencies: [
        .product(name: "InlineSpeech", package: "InlineSpeech"),
      ] + (withQwen ? [.product(name: "Qwen3ASR", package: "speech-swift")] : []),
      swiftSettings: [.swiftLanguageMode(.v6)] + (withQwen ? [.define("BENCH_QWEN")] : [])
    ),
  ]
)
