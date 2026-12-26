// swift-tools-version: 6.3
// The swift-tools-version declares the minimum version of Swift required to build this package.

import PackageDescription

let swiftSettings: [SwiftSetting] = [
  .swiftLanguageMode(.v6),
]

let package = Package(
  name: "InlineKit",
  defaultLocalization: "en",
  platforms: [
    .iOS(.v18),
    .macOS(.v15),
  ],
  products: [
    // Products define the executables and libraries a package produces, making them visible to other packages.
    .library(
      name: "InlineAvatarCore",
      targets: ["InlineAvatarCore"]
    ),
    .library(
      name: "InlineNotificationFence",
      targets: ["InlineNotificationFence"]
    ),
    .library(
      name: "InlineSharedSnapshot",
      targets: ["InlineSharedSnapshot"]
    ),
    .library(
      name: "InlineWidgetUI",
      targets: ["InlineWidgetUI"]
    ),
    .library(
      name: "InlineShare",
      targets: ["InlineShare"]
    ),
    .library(
      name: "InlineKit",
      targets: ["InlineKit"]
    ),
    .library(
      name: "InlineConfig",
      targets: ["InlineConfig"]
    ),
    .library(
      name: "Logger",
      targets: ["Logger"]
    ),
    .library(
      name: "InlineProtocol",
      targets: ["InlineProtocol"]
    ),
    .library(
      name: "FileAttachments",
      targets: ["FileAttachments"]
    ),
    .library(
      name: "RealtimeV2",
      targets: ["RealtimeV2"]
    ),
    .library(
      name: "InlineSearch",
      targets: ["InlineSearch"]
    ),
    .library(
      name: "AnimatedMedia",
      targets: ["AnimatedMedia"]
    ),
    .library(
      name: "InlineAudioPlayback",
      targets: ["InlineAudioPlayback"]
    ),
    .library(
      name: "InlineGrid",
      targets: ["InlineGrid"]
    ),
    .library(
      name: "InlineRTC",
      targets: ["InlineRTC"]
    ),
    .library(
      name: "InlineDotVoice",
      targets: ["InlineDotVoice"]
    ),
  ],
  dependencies: [
    .package(path: "../InlineThumbnailing"),
    .package(url: "https://github.com/weichsel/ZIPFoundation.git", exact: "0.9.20"),
    .package(url: "https://github.com/attaswift/BigInt.git", exact: "6.0.0"),
    .package(url: "https://github.com/inline-chat/GRDB.swift", from: "7.12.0"),
    // Keep SQLCipher exact so every SwiftPM root and Xcode preview resolves
    // the same binary framework used by GRDBSQLCipher.
    .package(url: "https://github.com/sqlcipher/SQLCipher.swift.git", exact: "4.20.0"),
    .package(url: "https://github.com/inline-chat/GRDBQuery", from: "0.11.5"),
    .package(url: "https://github.com/getsentry/sentry-cocoa", from: "9.5.1"),
    .package(url: "https://github.com/apple/swift-protobuf.git", from: "1.38.1"),
    .package(url: "https://github.com/kean/Get", from: "2.2.1"),
    .package(url: "https://github.com/kean/Nuke", from: "12.8.0"),
    .package(
      url: "https://github.com/apple/swift-atomics.git",
      .upToNextMajor(from: "1.2.0")
    ),
    .package(url: "https://github.com/apple/swift-async-algorithms", from: "1.1.5"),
    // LiveKit 2.15.2 plus Inline's custom RTCAudioDevice injection seam. This
    // commit consumes LiveKit's official M144 WebRTC binary with platform TURN/TLS trust.
    .package(
      url: "https://github.com/inline-chat/client-sdk-swift.git",
      revision: "46381d630c80c84ea1ebe672fb3e591b605d91ac"
    ),
    // The WebRTC binary LiveKit resolves; pinned to the same version so Dot
    // voice calls use plain peer connections from the same framework.
    .package(url: "https://github.com/livekit/webrtc-xcframework.git", exact: "144.7559.13"),
    .package(
      url: "https://github.com/apple/swift-collections.git",
      .upToNextMajor(from: "1.5.1")
    ),
  ],
  targets: [
    // Targets are the basic building blocks of a package, defining a module or a test suite.
    // Targets can depend on other targets in this package and products from dependencies.

    // sqlite3_config is variadic, so Swift cannot call it; this C shim sets process-wide SQLite options
    // before the first connection opens.
    .target(
      name: "InlineSQLiteTuning",
      dependencies: [.product(name: "SQLCipher", package: "SQLCipher.swift")]
    ),

    .target(
      name: "InlineAvatarCore",
      swiftSettings: swiftSettings
    ),

    // Account fence and notification sync rules shared with the iOS notification service
    // extension. Dependency-free so the extension can link it without the app's auth, database or
    // network stack.
    .target(
      name: "InlineNotificationFence",
      swiftSettings: swiftSettings
    ),

    // Snapshots the iOS app publishes in the app group for its share and widget extensions.
    // Extensions never open the app's database; they read these files and check the owner
    // against the account fence. Kept light so the widget can link it without InlineKit.
    .target(
      name: "InlineSharedSnapshot",
      dependencies: ["InlineNotificationFence"],
      swiftSettings: swiftSettings
    ),

    // Home and lock screen widget views and row selection. A package target, not widget
    // extension sources, so tests can render every widget from sample snapshots.
    .target(
      name: "InlineWidgetUI",
      dependencies: ["InlineAvatarCore", "InlineSharedSnapshot"],
      swiftSettings: swiftSettings
    ),

    .target(
      name: "Logger",
      dependencies: [
        .product(name: "Sentry", package: "sentry-cocoa"),
      ],
      swiftSettings: swiftSettings
    ),

    .target(
      name: "InlineKit",
      dependencies: [
        .product(name: "ZIPFoundation", package: "ZIPFoundation"),
        .product(name: "InlineThumbnailing", package: "InlineThumbnailing"),
        .product(name: "GRDB", package: "GRDB.swift"),
        .product(name: "GRDBQuery", package: "GRDBQuery"),
        .product(name: "Sentry", package: "sentry-cocoa"),
        .product(name: "Atomics", package: "swift-atomics"),
        .product(name: "Get", package: "Get"),
        .product(name: "Nuke", package: "Nuke"),
        .product(name: "AsyncAlgorithms", package: "swift-async-algorithms"),
        "InlineConfig",
        "InlineProtocol",
        "InlineSQLiteTuning",
        "AnimatedMedia",
        "WebMVideo",
        "InlineAudioPlayback",
        "Logger",
        "Auth",
        "RealtimeV2",
        "InlineAvatarCore",
        "InlineNotificationFence",
        "InlineObjectCache",
      ],
      swiftSettings: swiftSettings
    ),

    // Storage-agnostic record cache and remote loader. No dependencies, so it
    // can be tested without a database or a network.
    .target(
      name: "InlineObjectCache",
      swiftSettings: swiftSettings
    ),

    .target(
      name: "InlineGrid",
      dependencies: ["InlineKit", "InlineRTC", "InlineAudioPlayback", "InlineProtocol", "RealtimeV2", "Auth", "Logger"],
      swiftSettings: swiftSettings
    ),

    .target(
      name: "InlineRTC",
      dependencies: [
        .product(name: "Atomics", package: "swift-atomics"),
        .product(name: "LiveKit", package: "client-sdk-swift"),
        "Logger",
        "InlineAudioPlayback",
      ],
      // Retain failed and superseded audio backends as source-only archives.
      // The compiled macOS path is the directional AUHAL RTCAudioDevice.
      exclude: [
        "Audio/MacGridAudioIO.swift",
        "Audio/MacGridAudioSampleBuffer.swift",
        "Audio/MacGridPlatformAudioCaptureState.swift",
        "Audio/MacGridWebRTCAudioLifecycleController.swift",
        "Audio/MacGridWebRTCInputDeviceController.swift",
        "Engine/LiveKitGridAudioDriver.swift",
      ],
      swiftSettings: swiftSettings
    ),

    // ChatGPT Dot voice calls: a plain WebRTC peer to OpenAI, with call
    // setup relayed by whoever holds the ChatGPT token.
    .target(
      name: "InlineDotVoice",
      dependencies: [
        .product(name: "LiveKitWebRTC", package: "webrtc-xcframework"),
        "Logger",
      ],
      swiftSettings: swiftSettings
    ),

    .target(
      name: "InlineConfig",
      swiftSettings: swiftSettings
    ),

    .target(
      name: "AnimatedMedia",
      swiftSettings: swiftSettings
    ),

    // Converts WebM videos, which Apple's frameworks can't open, to MP4 before they are sent.
    .target(
      name: "WebMVideo",
      dependencies: ["CWebM"],
      swiftSettings: swiftSettings
    ),

    // The WebM parser (libwebm, vendored) and a small C interface to it and to the decoders.
    .target(
      name: "CWebM",
      dependencies: ["CVPX"],
      exclude: ["NOTICE.md", "libwebm/LICENSE.TXT", "libwebm/PATENTS.TXT"],
      cxxSettings: [.headerSearchPath("libwebm")]
    ),

    // The VP8 and VP9 decoders of libvpx. Rebuild with scripts/apple/build-vpx-xcframework.sh.
    .binaryTarget(name: "CVPX", path: "Frameworks/CVPX.xcframework"),

    .target(
      name: "InlineAudioPlayback",
      swiftSettings: swiftSettings
    ),

    .target(
      name: "Auth",
      dependencies: [
        "InlineConfig",
        "InlineNotificationFence",
        "InlineProtocol",
        "Logger",
      ],
      swiftSettings: swiftSettings
    ),

    .target(
      name: "InlineProtocol",
      dependencies: [
        .product(name: "BigInt", package: "BigInt"),
        .product(name: "SwiftProtobuf", package: "swift-protobuf"),
        "Logger",
      ],
      resources: [
        .copy("Resources/inline-protocol-v1.json"),
      ],
      swiftSettings: swiftSettings
    ),

    .target(
      name: "FileAttachments",
      dependencies: [
        "InlineKit",
        "Logger",
      ],
      swiftSettings: swiftSettings
    ),

    // The realtime client as one state machine, without sockets, clocks or a database. The Rust
    // `crates/core` is the same machine; both replay `conformance/realtime`.
    .target(
      name: "RealtimeCore",
      dependencies: ["InlineProtocol"],
      swiftSettings: swiftSettings
    ),

    .target(
      name: "RealtimeV2",
      dependencies: [
        .product(name: "AsyncAlgorithms", package: "swift-async-algorithms"),
        .product(name: "Collections", package: "swift-collections"),
        "Logger",
        "InlineProtocol",
        "InlineConfig",
        "Auth",
        "RealtimeCore",
      ],
      exclude: [
        "README.md",
      ],
      swiftSettings: swiftSettings
    ),

    // The share extension without its views: reads what an app shares, prepares and uploads it,
    // and sends it. A package target so its rules can be tested without an extension.
    .target(
      name: "InlineShare",
      dependencies: ["InlineKit", "InlineSharedSnapshot", "InlineProtocol", "RealtimeV2", "Auth", "Logger"],
      swiftSettings: swiftSettings
    ),

    .target(
      name: "InlineSearch",
      dependencies: [
        "InlineKit",
        "Logger",
      ],
      swiftSettings: swiftSettings
    ),

    .testTarget(
      name: "InlineAvatarCoreTests",
      dependencies: ["InlineAvatarCore"],
      swiftSettings: swiftSettings
    ),

    .testTarget(
      name: "InlineNotificationFenceTests",
      dependencies: ["InlineNotificationFence"],
      swiftSettings: swiftSettings
    ),

    .testTarget(
      name: "InlineSharedSnapshotTests",
      dependencies: ["InlineSharedSnapshot", "InlineNotificationFence"],
      swiftSettings: swiftSettings
    ),

    .testTarget(
      name: "InlineWidgetUITests",
      dependencies: ["InlineWidgetUI", "InlineSharedSnapshot"],
      swiftSettings: swiftSettings
    ),

    .testTarget(
      name: "InlineProtocolTests",
      dependencies: ["InlineProtocol"],
      swiftSettings: swiftSettings
    ),

    .testTarget(
      name: "InlineKitTests",
      dependencies: [
        .product(name: "ZIPFoundation", package: "ZIPFoundation"),
        "InlineAvatarCore",
        "InlineKit",
        "InlineNotificationFence",
        .product(name: "InlineThumbnailing", package: "InlineThumbnailing"),
        "RealtimeTestSupport",
        "WebMVideo",
      ],
      swiftSettings: swiftSettings
    ),

    .testTarget(
      name: "RealtimeCoreTests",
      dependencies: ["RealtimeCore", "InlineProtocol", .product(name: "SwiftProtobuf", package: "swift-protobuf")],
      swiftSettings: swiftSettings
    ),

    .target(
      name: "RealtimeTestSupport",
      dependencies: [
        "RealtimeV2",
        "InlineProtocol",
        .product(name: "AsyncAlgorithms", package: "swift-async-algorithms"),
      ],
      path: "Tests/RealtimeTestSupport",
      swiftSettings: swiftSettings
    ),

    .testTarget(
      name: "RealtimeV2Tests",
      dependencies: [
        "RealtimeV2",
        "RealtimeCore",
        "RealtimeTestSupport",
        "InlineProtocol",
        .product(name: "AsyncAlgorithms", package: "swift-async-algorithms"),
      ],
      swiftSettings: swiftSettings
    ),

    .testTarget(
      name: "InlineObjectCacheTests",
      dependencies: ["InlineObjectCache"],
      swiftSettings: swiftSettings
    ),

    .testTarget(
      name: "LoggerTests",
      dependencies: ["Logger"],
      swiftSettings: swiftSettings
    ),

    .testTarget(
      name: "InlineGridTests",
      dependencies: ["InlineGrid", "InlineKit", "InlineProtocol", "InlineRTC", "Auth", "Logger", "RealtimeV2"],
      swiftSettings: swiftSettings
    ),

    .testTarget(
      name: "InlineRTCTests",
      dependencies: ["InlineRTC"],
      // Superseded backend tests remain beside their source as investigation
      // evidence; the directional AUHAL path owns a new focused test graph.
      exclude: [
        "Audio/MacGridPlatformAudioCaptureStateTests.swift",
        "Audio/MacGridWebRTCAudioLifecycleControllerTests.swift",
        "Audio/MacGridWebRTCInputDeviceControllerTests.swift",
        "Engine/LiveKitGridAudioDriverTests.swift",
        "MacGridAudioSampleBufferTests.swift",
      ],
      swiftSettings: swiftSettings
    ),

    .testTarget(
      name: "InlineDotVoiceTests",
      dependencies: ["InlineDotVoice"],
      swiftSettings: swiftSettings
    ),

    .testTarget(
      name: "InlineShareTests",
      dependencies: ["InlineShare", "InlineKit", "InlineSharedSnapshot", "InlineProtocol", "RealtimeV2"],
      swiftSettings: swiftSettings
    ),

    .testTarget(
      name: "InlineSearchTests",
      dependencies: ["InlineSearch", "InlineKit"],
      swiftSettings: swiftSettings
    ),

    .testTarget(
      name: "AnimatedMediaTests",
      dependencies: ["AnimatedMedia"],
      swiftSettings: swiftSettings
    ),

    .testTarget(
      name: "WebMVideoTests",
      dependencies: ["WebMVideo", "CWebM"],
      resources: [.copy("Samples")],
      swiftSettings: swiftSettings
    ),

    .testTarget(
      name: "InlineAudioPlaybackTests",
      dependencies: ["InlineAudioPlayback"],
      swiftSettings: swiftSettings
    ),
  ],
  cxxLanguageStandard: .cxx17
)
