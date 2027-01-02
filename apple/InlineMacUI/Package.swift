// swift-tools-version: 6.3
// The swift-tools-version declares the minimum version of Swift required to build this package.

import PackageDescription

let baseDependencies: [PackageDescription.Target.Dependency] = [
  "InlineKit",
  .product(name: "InlineRTC", package: "InlineKit"),
  .product(name: "InlineMacSidebarModel", package: "InlineMacSidebarModel"),
  "InlineUI",
  .product(name: "Translation", package: "InlineUI"),
  .product(name: "TimelineCore", package: "InlineTimeline"),
  .product(name: "TimelineAppKit", package: "InlineTimeline"),
]

let swiftSettings: [SwiftSetting] = [
  .swiftLanguageMode(.v6),
]

let package = Package(
  name: "InlineMacUI",
  defaultLocalization: "en",

  platforms: [
    .macOS(.v15),
  ],

  products: [
    .library(name: "InlineCLIInstaller", targets: ["InlineCLIInstaller"]),
    .library(name: "InlineMacUI", targets: ["InlineMacUI"]),
    .library(name: "InlineMacTabStrip", targets: ["InlineMacTabStrip"]),
    .library(name: "InlineMacHotkeys", targets: ["InlineMacHotkeys"]),
    .library(name: "MacDevtools", targets: ["MacDevtools"]),
    .library(name: "MacTheme", targets: ["MacTheme"]),
  ],

  dependencies: [
    .package(name: "InlineKit", path: "../InlineKit"),
    .package(name: "InlineMacSidebarModel", path: "../InlineMacSidebarModel"),
    .package(name: "InlineUI", path: "../InlineUI"),
    .package(name: "InlineContextMenu", path: "../InlineContextMenu"),
    .package(name: "InlineTimeline", path: "../InlineTimeline"),
    .package(name: "InlineSpeech", path: "../InlineSpeech"),
    // .package(url: "https://github.com/kean/Nuke", from: "12.8.0"),
  ],

  targets: [
    .testTarget(
      name: "MacDevtoolsTests",
      dependencies: ["MacDevtools"],
      swiftSettings: swiftSettings
    ),
    .target(
      name: "InlineCLIInstaller",
      dependencies: [],
      resources: [.process("Resources")],
      swiftSettings: swiftSettings
    ),

    .target(
      name: "InlineMacTabStrip",
      dependencies: ["MacTheme"],
      swiftSettings: swiftSettings
    ),

    .target(
      name: "InlineMacUI",
      dependencies: baseDependencies + [
        "InlineMacHotkeys",
        "InlineMacTabStrip",
        "MacTheme",
        .product(name: "InlineContextMenu", package: "InlineContextMenu"),
        .product(name: "InlineStickers", package: "InlineUI"),
        .product(name: "StickerMedia", package: "InlineKit"),
        .product(name: "InlineSpeech", package: "InlineSpeech"),
      ],
      swiftSettings: swiftSettings
    ),

    .target(
      name: "InlineMacHotkeys",
      dependencies: [],
      swiftSettings: swiftSettings
    ),

    .target(
      name: "MacDevtools",
      dependencies: [
        .product(name: "InlineConfig", package: "InlineKit"),
        .product(name: "Logger", package: "InlineKit"),
      ],
      swiftSettings: swiftSettings
    ),

    .target(
      name: "MacTheme",
      dependencies: [
        .product(name: "InlineTheme", package: "InlineUI"),
      ],
      swiftSettings: swiftSettings
    ),

    .testTarget(
      name: "InlineCLIInstallerTests",
      dependencies: ["InlineCLIInstaller"],
      swiftSettings: swiftSettings
    ),

    .testTarget(
      name: "InlineMacUITests",
      dependencies: ["InlineMacUI", "MacTheme"],
      swiftSettings: swiftSettings
    ),

    .testTarget(
      name: "InlineMacHotkeysTests",
      dependencies: ["InlineMacHotkeys"],
      swiftSettings: swiftSettings
    ),
  ]
)
