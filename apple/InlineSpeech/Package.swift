// swift-tools-version: 6.2

import PackageDescription

let package = Package(
  name: "InlineSpeech",
  platforms: [.macOS(.v15), .iOS(.v18)],
  products: [
    .library(name: "InlineSpeech", targets: ["InlineSpeech"]),
  ],
  dependencies: [
    // ASR only: no TTS, diarizer or the NeMo text-normalization staticlib.
    .package(url: "https://github.com/FluidInference/FluidAudio.git", from: "0.18.6", traits: []),
    .package(url: "https://github.com/argmaxinc/argmax-oss-swift.git", from: "1.1.1"),
  ],
  targets: [
    .target(
      name: "InlineSpeech",
      dependencies: [
        .product(name: "FluidAudio", package: "FluidAudio"),
        .product(name: "WhisperKit", package: "argmax-oss-swift"),
        "CTinyASR",
      ],
      swiftSettings: [.swiftLanguageMode(.v6)]
    ),
    // Telegram's tinyasr (vendor/tinyasr, GPL-3.0-or-later) as a static library.
    // Rebuild with scripts/apple/build-tinyasr-xcframework.sh.
    .binaryTarget(name: "CTinyASR", path: "Frameworks/CTinyASR.xcframework"),
    .testTarget(
      name: "InlineSpeechTests",
      dependencies: ["InlineSpeech"],
      swiftSettings: [.swiftLanguageMode(.v6)]
    ),
  ]
)
