// swift-tools-version: 6.3

import PackageDescription

let swiftSettings: [SwiftSetting] = [
  .swiftLanguageMode(.v6),
]

/// Language detection and translation policy, independent of the database and UI.
let package = Package(
  name: "InlineTranslation",
  platforms: [
    .iOS(.v18),
    .macOS(.v15),
  ],
  products: [
    .library(name: "InlineTranslation", targets: ["InlineTranslation"]),
  ],
  targets: [
    .target(
      name: "InlineTranslation",
      swiftSettings: swiftSettings
    ),
    .testTarget(
      name: "InlineTranslationTests",
      dependencies: ["InlineTranslation"],
      resources: [.copy("Resources")],
      swiftSettings: swiftSettings
    ),
  ]
)
