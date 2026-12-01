import Foundation
import ImageIO
import InlineSharedSnapshot
import InlineWidgetUI
import SwiftUI
import Testing

/// Renders every widget at its iPhone size from the sample snapshot. Set `WIDGET_RENDER_DIR` to
/// keep the PNGs for review; without it the test only checks that each one renders.
@MainActor
struct WidgetRenderTests {
  struct Case {
    let name: String
    let layout: WidgetLayout
    let view: AnyView
  }

  @Test func rendersEveryWidget() throws {
    let content = WidgetContent.snapshot(.sample())
    var cases: [Case] = []
    for layout in [WidgetLayout.small, .medium, .large, .circular, .rectangular, .inline] {
      for filter in [WidgetInboxFilter.recent, .unread, .pinned] {
        cases.append(Case(name: "inbox-\(filter.title.lowercased())-\(layout.rawValue)", layout: layout, view: AnyView(InboxWidgetView(content: content, filter: filter, layout: layout))))
      }
      guard layout != .large else { continue }
      cases.append(Case(name: "chat-\(layout.rawValue)", layout: layout, view: AnyView(ChatWidgetView(content: content, chatKey: "chat:101", layout: layout))))
      cases.append(Case(name: "chat-unset-\(layout.rawValue)", layout: layout, view: AnyView(ChatWidgetView(content: content, chatKey: nil, layout: layout))))
      cases.append(Case(name: "people-thread-\(layout.rawValue)", layout: layout, view: AnyView(PeopleWidgetView(content: content, chosenUserIDs: [], action: .newThread, layout: layout))))
    }
    var allCaughtUp = WidgetChatsSnapshot.sample()
    for index in allCaughtUp.chats.indices {
      allCaughtUp.chats[index].isUnread = false
      allCaughtUp.chats[index].unreadCount = 0
    }
    allCaughtUp.unreadChatCount = 0
    cases.append(Case(name: "inbox-unread-empty-medium", layout: .medium, view: AnyView(InboxWidgetView(content: .snapshot(allCaughtUp), filter: .unread, layout: .medium))))
    cases.append(Case(name: "inbox-signedout-medium", layout: .medium, view: AnyView(InboxWidgetView(content: .signedOut, filter: .recent, layout: .medium))))

    let directory = ProcessInfo.processInfo.environment["WIDGET_RENDER_DIR"].map { URL(fileURLWithPath: $0) }
    if let directory {
      try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    }

    for item in cases {
      for scheme in [ColorScheme.light, .dark] {
        let renderer = ImageRenderer(content: Self.framed(item, scheme: scheme))
        renderer.scale = 2
        let image = try #require(renderer.cgImage, "\(item.name) did not render")
        #expect(image.width > 0)
        if let directory {
          try Self.writePNG(image, to: directory.appendingPathComponent("\(item.name)-\(scheme == .dark ? "dark" : "light").png"))
        }
      }
    }

    // One sheet per theme with every case, for reviewing the whole set at once.
    if let directory {
      for scheme in [ColorScheme.light, .dark] {
        let groups = Dictionary(grouping: cases, by: { $0.name.split(separator: "-").dropLast().joined(separator: "-") })
        let sheet = VStack(alignment: .leading, spacing: 0) {
          ForEach(groups.keys.sorted(), id: \.self) { key in
            HStack(alignment: .top, spacing: 0) {
              ForEach(groups[key]!, id: \.name) { item in
                Self.framed(item, scheme: scheme)
              }
            }
          }
        }
        .background(scheme == .dark ? Color.black : Color(white: 0.85))
        let renderer = ImageRenderer(content: sheet)
        renderer.scale = 1.5
        let image = try #require(renderer.cgImage)
        try Self.writePNG(image, to: directory.appendingPathComponent("_sheet-\(scheme == .dark ? "dark" : "light").png"))
      }
    }
  }

  static func framed(_ item: Case, scheme: ColorScheme) -> some View {
    let size = Self.size(for: item.layout)
    return item.view
      .padding(item.layout.isAccessory ? 0 : 16)
      .frame(width: size.width, height: size.height)
      .background(item.layout.isAccessory ? Color.gray.opacity(0.35) : (scheme == .dark ? Color(white: 0.11) : Color.white))
      .clipShape(RoundedRectangle(cornerRadius: item.layout.isAccessory ? 8 : 22, style: .continuous))
      .padding(12)
      .background(scheme == .dark ? Color.black : Color(white: 0.85))
      .environment(\.colorScheme, scheme)
  }

  /// iPhone 15 Pro widget sizes.
  static func size(for layout: WidgetLayout) -> CGSize {
    switch layout {
    case .small: CGSize(width: 158, height: 158)
    case .medium: CGSize(width: 338, height: 158)
    case .large, .extraLarge: CGSize(width: 338, height: 354)
    case .circular: CGSize(width: 72, height: 72)
    case .rectangular: CGSize(width: 160, height: 72)
    case .inline: CGSize(width: 234, height: 26)
    }
  }

  static func writePNG(_ image: CGImage, to url: URL) throws {
    guard let destination = CGImageDestinationCreateWithURL(url as CFURL, "public.png" as CFString, 1, nil) else {
      throw CocoaError(.fileWriteUnknown)
    }
    CGImageDestinationAddImage(destination, image, nil)
    guard CGImageDestinationFinalize(destination) else { throw CocoaError(.fileWriteUnknown) }
  }
}
