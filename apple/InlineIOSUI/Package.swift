// swift-tools-version: 6.3
// The swift-tools-version declares the minimum version of Swift required to build this package.

import PackageDescription

let baseDependencies: [Target.Dependency] = [
  "InlineKit",
  "InlineUI",
  .product(name: "TimelineCore", package: "InlineTimeline"),
  .product(name: "TimelineUIKit", package: "InlineTimeline"),
]

let package = Package(
  name: "InlineIOSUI",
  defaultLocalization: "en",

  platforms: [
    // Keep macOS here so `swift build`/`swift test` works on dev machines without needing an iOS destination.
    // iOS-only code should be gated with `#if os(iOS)` / `#if canImport(UIKit)` as needed.
    .iOS(.v18),
    .macOS(.v15),
  ],

  products: [
    .library(name: "InlineIOSUI", targets: ["InlineIOSUI"]),
    .library(name: "Onboarding", targets: ["Onboarding"]),
    .library(name: "InlineAppIntents", targets: ["InlineAppIntents"]),
    .library(name: "InlineSiriEntities", targets: ["InlineSiriEntities"]),
  ],

  dependencies: [
    .package(name: "InlineKit", path: "../InlineKit"),
    .package(name: "InlineUI", path: "../InlineUI"),
    .package(name: "InlineTimeline", path: "../InlineTimeline"),
  ],

  targets: [
    // Links no other target: the notification extension uses it.
    .target(
      name: "InlineSiriEntities",
      swiftSettings: [.swiftLanguageMode(.v6)]
    ),
    .target(
      name: "InlineAppIntents",
      dependencies: [
        "InlineSiriEntities",
        .product(name: "InlineKit", package: "InlineKit"),
        .product(name: "RealtimeV2", package: "InlineKit"),
      ],
      swiftSettings: [.swiftLanguageMode(.v6)]
    ),
    .testTarget(
      name: "InlineAppIntentsTests",
      dependencies: ["InlineAppIntents", "InlineSiriEntities"],
      swiftSettings: [.swiftLanguageMode(.v6)]
    ),
    .target(
      name: "InlineIOSUI",
      dependencies: baseDependencies,
      swiftSettings: [
        .swiftLanguageMode(.v6),
      ]
    ),

    .target(
      name: "Onboarding",
      path: "Sources/Onborading",
      swiftSettings: [
        .swiftLanguageMode(.v6),
      ]
    ),

    .testTarget(
      name: "InlineIOSUITests",
      dependencies: ["InlineIOSUI"]
    ),
  ]
)
