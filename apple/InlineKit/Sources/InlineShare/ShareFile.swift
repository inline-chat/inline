import Foundation

public enum ShareFileKind: Sendable, Equatable {
  case photo
  case video
  case document
}

/// A file the sharing app offers. Nothing is read from it until it is prepared.
public struct ShareFile: Identifiable, Sendable {
  enum Source: @unchecked Sendable {
    case provider(NSItemProvider, typeIdentifier: String)
    case url(URL)
  }

  public let id: UUID
  let source: Source
  /// The name the sharing app gave, if it gave one.
  let suggestedName: String?
  /// The name to show and send until the file itself is read.
  public let name: String
  let typeIdentifier: String?
  public let kind: ShareFileKind

  init(source: Source, suggestedName: String?, typeIdentifier: String?, kind: ShareFileKind) {
    id = UUID()
    self.source = source
    self.suggestedName = suggestedName
    self.typeIdentifier = typeIdentifier
    self.kind = kind
    let fileURL: URL? = if case let .url(url) = source { url } else { nil }
    name = ShareFileNames.name(suggested: suggestedName, fileURL: fileURL, typeIdentifier: typeIdentifier)
  }
}

/// What the sharing app handed over.
public struct ShareContent: Sendable {
  public var files: [ShareFile]
  public var texts: [String]
  public var links: [URL]

  public init(files: [ShareFile] = [], texts: [String] = [], links: [URL] = []) {
    self.files = files
    self.texts = texts
    self.links = links
  }

  public var isEmpty: Bool { files.isEmpty && texts.isEmpty && links.isEmpty }

  public func count(of kind: ShareFileKind) -> Int { files.count { $0.kind == kind } }

  /// The message: what the person wrote, then the shared text, then the links that neither of
  /// them already has. Apps often share a link both on its own and inside their text.
  public func messageText(caption: String = "") -> String? {
    var parts: [String] = []
    for text in [caption] + texts {
      let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
      if !trimmed.isEmpty { parts.append(trimmed) }
    }
    let links = links.map(\.absoluteString).filter { link in
      // "https://inline.chat/" and "https://inline.chat" are the same link.
      let bare = link.hasSuffix("/") ? String(link.dropLast()) : link
      return !parts.contains { ShareContent.text($0, containsLink: bare) }
    }
    if !links.isEmpty { parts.append(links.joined(separator: "\n")) }
    return parts.isEmpty ? nil : parts.joined(separator: "\n\n")
  }

  /// Whether `text` has this link, and not only a longer one that starts with it.
  private static func text(_ text: String, containsLink link: String) -> Bool {
    var search = text.startIndex ..< text.endIndex
    while let range = text.range(of: link, range: search) {
      var rest = text[range.upperBound...]
      if rest.first == "/" { rest = rest.dropFirst() }
      guard let next = rest.first else { return true }
      if next.isWhitespace || "\"'<>()[]{},;".contains(next) { return true }
      // Punctuation that ends a sentence rather than going on with the link.
      if ".!?:".contains(next), rest.dropFirst().first?.isWhitespace != false { return true }
      search = range.upperBound ..< text.endIndex
    }
    return false
  }
}
