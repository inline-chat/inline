import Foundation

public struct UrlPreviewDisplayContent: Equatable, Sendable {
  public let source: String?
  public let title: String
  public let subtitle: String?
}

public struct UrlPreviewLargeDisplayContent: Equatable, Sendable {
  public let style: UrlPreviewLargeStyle
  public let title: String?
  public let body: String?
  public let subtitle: String?
  public let authorName: String?
  public let authorSubtitle: String?
}

public enum UrlPreviewLargeStyle: Codable, Equatable, Hashable, Sendable {
  case standard
  case x
}

public extension UrlPreview {
  var openURL: URL? {
    Self.openURL(for: url)
  }

  func displayContent(maxDescriptionLength: Int) -> UrlPreviewDisplayContent {
    let source = displaySource
    let title = title?.nilIfEmpty ?? source ?? url
    let description = description?.limitedDisplayText(maxLength: maxDescriptionLength)
    let subtitleSource = title.isSameDisplayText(as: source) ? nil : source
    let subtitle = [subtitleSource, displayDurationText, description]
      .compactMap(\.self)
      .joined(separator: " • ")
      .nilIfEmpty

    return UrlPreviewDisplayContent(source: source, title: title, subtitle: subtitle)
  }

  var displaySource: String? {
    let host = displayUrl.flatMap(Self.normalizedHost(for:)) ?? Self.normalizedHost(for: url)
    if let provider = knownProviderName(provider: provider, siteName: siteName, host: host) {
      return provider
    }

    return host
  }

  var isNotionPreview: Bool {
    displaySource == KnownURLPreviewProvider.notion.displayName
  }

  var largePreviewAuthorName: String? {
    author?.nilIfEmpty
  }

  var largePreviewStyle: UrlPreviewLargeStyle {
    largePreviewProvider == .x && mediaType?.isSameDisplayText(as: "article") != true ? .x : .standard
  }

  func largeDisplayContent(maxDescriptionLength: Int) -> UrlPreviewLargeDisplayContent {
    switch largePreviewStyle {
    case .standard:
      let source = displaySource
      let title = title?.nilIfEmpty ?? source ?? url
      let authorName = isLargePreviewAuthorProvider ? largePreviewAuthorName : nil
      let description = description?.limitedDisplayText(maxLength: maxDescriptionLength)
      let subtitleSource = authorName == nil && !title.isSameDisplayText(as: source) ? source : nil
      let subtitle = [subtitleSource, displayDurationText, description]
        .compactMap(\.self)
        .joined(separator: " • ")
        .nilIfEmpty

      return UrlPreviewLargeDisplayContent(
        style: .standard,
        title: title,
        body: nil,
        subtitle: subtitle,
        authorName: authorName,
        authorSubtitle: authorName == nil ? nil : source
      )

    case .x:
      let authorName = largePreviewAuthorName
      return UrlPreviewLargeDisplayContent(
        style: .x,
        title: nil,
        body: description?.limitedDisplayText(maxLength: maxDescriptionLength),
        subtitle: nil,
        authorName: authorName,
        authorSubtitle: authorName == nil ? nil : displaySource
      )
    }
  }

  func shouldShowLargePreviewAuthor(hasAuthorPhoto: Bool) -> Bool {
    guard isLargePreviewAuthorProvider else { return false }
    return hasAuthorPhoto || largePreviewAuthorName != nil
  }

  private var isLargePreviewAuthorProvider: Bool {
    guard let provider = largePreviewProvider else {
      return false
    }

    return provider == .youtube || provider == .x
  }

  private var largePreviewProvider: KnownURLPreviewProvider? {
    let host = displayUrl.flatMap(Self.normalizedHost(for:)) ?? Self.normalizedHost(for: url)
    return knownProvider(provider: provider, siteName: siteName, host: host)
  }

  private var displayDurationText: String? {
    guard isVideoPreview, let seconds = displayDurationSeconds else { return nil }
    return Self.formatDuration(seconds)
  }

  private var displayDurationSeconds: Int? {
    if let externalDuration, externalDuration > 0 {
      return externalDuration
    }

    if let embedDuration, embedDuration > 0 {
      return embedDuration
    }

    if let duration, duration > 0, duration <= Int64(Int.max) {
      return Int(duration)
    }

    return nil
  }

  private static func normalizedHost(for url: String) -> String? {
    let value = url.trimmingCharacters(in: .whitespacesAndNewlines)
    let host = URLComponents(string: value)?.host
      ?? URLComponents(string: "https://\(value)")?.host

    return host?.nilIfEmpty?.lowercased()
      .replacingOccurrences(of: "^www\\.", with: "", options: .regularExpression)
  }

  private static func openURL(for url: String) -> URL? {
    let value = url.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !value.isEmpty else { return nil }

    if URLComponents(string: value)?.scheme != nil {
      return webURL(from: value)
    }

    if value.hasPrefix("//") {
      return webURL(from: "https:\(value)")
    }

    return webURL(from: "https://\(value)")
  }

  private static func webURL(from value: String) -> URL? {
    guard let components = URLComponents(string: value),
          let scheme = components.scheme?.lowercased(),
          scheme == "http" || scheme == "https",
          components.host?.nilIfEmpty != nil,
          components.user == nil,
          components.password == nil
    else {
      return nil
    }

    return components.url
  }

  private static func formatDuration(_ totalSeconds: Int) -> String {
    let hours = totalSeconds / 3_600
    let minutes = (totalSeconds / 60) % 60
    let seconds = totalSeconds % 60

    if hours > 0 {
      return String(format: "%d:%02d:%02d", hours, minutes, seconds)
    }

    return String(format: "%d:%02d", minutes, seconds)
  }

  private func knownProviderName(provider: String?, siteName: String?, host: String?) -> String? {
    knownProvider(provider: provider, siteName: siteName, host: host)?.displayName
  }

  private func knownProvider(provider: String?, siteName: String?, host: String?) -> KnownURLPreviewProvider? {
    for knownProvider in KnownURLPreviewProvider.allCases {
      if let host, knownProvider.matches(host: host) {
        return knownProvider
      }

      if knownProvider.matches(label: provider) || knownProvider.matches(label: siteName) {
        return knownProvider
      }
    }

    return nil
  }
}

private enum KnownURLPreviewProvider: CaseIterable {
  case loom
  case youtube
  case vimeo
  case github
  case figma
  case notion
  case linear
  case sentry
  case x
  case reddit
  case tiktok
  case instagram
  case linkedIn

  var displayName: String { // l10n-ignore: brand names
    switch self {
    case .loom: "Loom"
    case .youtube: "YouTube"
    case .vimeo: "Vimeo"
    case .github: "GitHub"
    case .figma: "Figma"
    case .notion: "Notion"
    case .linear: "Linear"
    case .sentry: "Sentry"
    case .x: "X"
    case .reddit: "Reddit"
    case .tiktok: "TikTok"
    case .instagram: "Instagram"
    case .linkedIn: "LinkedIn"
    }
  }

  private var aliases: Set<String> {
    switch self {
    case .loom: ["loom"]
    case .youtube: ["youtube", "you tube"]
    case .vimeo: ["vimeo"]
    case .github: ["github", "git hub"]
    case .figma: ["figma"]
    case .notion: ["notion"]
    case .linear: ["linear"]
    case .sentry: ["sentry"]
    case .x: ["x", "twitter"]
    case .reddit: ["reddit"]
    case .tiktok: ["tiktok", "tik tok"]
    case .instagram: ["instagram"]
    case .linkedIn: ["linkedin", "linked in"]
    }
  }

  private var hosts: Set<String> {
    switch self {
    case .loom: ["loom.com"]
    case .youtube: ["youtube.com", "youtu.be", "youtube-nocookie.com"]
    case .vimeo: ["vimeo.com"]
    case .github: ["github.com"]
    case .figma: ["figma.com"]
    case .notion: ["notion.so", "notion.site"]
    case .linear: ["linear.app"]
    case .sentry: ["sentry.io"]
    case .x: ["x.com", "twitter.com"]
    case .reddit: ["reddit.com", "redd.it"]
    case .tiktok: ["tiktok.com"]
    case .instagram: ["instagram.com"]
    case .linkedIn: ["linkedin.com"]
    }
  }

  func matches(host: String) -> Bool {
    hosts.contains { host == $0 || host.hasSuffix(".\($0)") }
  }

  func matches(label: String?) -> Bool {
    guard let label = label?.normalizedProviderLabel else { return false }
    return aliases.contains(label)
  }
}

private extension String {
  var nilIfEmpty: String? {
    let value = trimmingCharacters(in: .whitespacesAndNewlines)
    return value.isEmpty ? nil : value
  }

  var normalizedProviderLabel: String? {
    let value = trimmingCharacters(in: .whitespacesAndNewlines)
      .lowercased()
      .replacingOccurrences(of: "\\s+", with: " ", options: .regularExpression)
    return value.isEmpty ? nil : value
  }

  func limitedDisplayText(maxLength: Int) -> String? {
    guard let value = nilIfEmpty else { return nil }
    guard maxLength > 0 else { return nil }
    guard value.count > maxLength else { return value }

    if maxLength <= 3 {
      return String(value.prefix(maxLength))
    }

    return "\(value.prefix(maxLength - 3))..."
  }

  func isSameDisplayText(as other: String?) -> Bool {
    normalizedProviderLabel == other?.normalizedProviderLabel
  }
}
