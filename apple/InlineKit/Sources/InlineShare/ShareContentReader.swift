import Foundation
import Logger
import UniformTypeIdentifiers

/// Reads what an app shares. Links and text are read here; files are only listed, and read when
/// they are prepared.
struct ShareContentReader: Sendable {
  struct Reading: Sendable {
    var content = ShareContent()
    /// Files and links beyond what one share takes.
    var skippedFiles = 0
    var skippedLinks = 0
    var unsupported = 0
  }

  /// As many as the app's own photo picker takes, sent as albums of ten.
  static let maximumFiles = 30
  static let maximumLinks = 10
  /// Links and text are in memory in the sharing app, so one that takes this long isn't coming.
  static let itemTimeout: Duration = .seconds(10)

  private static let log = Log.scoped("ShareContentReader")

  private enum Attachment: @unchecked Sendable {
    case file(ShareFile)
    case link(NSItemProvider)
    case text(NSItemProvider, typeIdentifier: String)
    case unsupported
  }

  private enum Piece: Sendable {
    case file(ShareFile)
    case link(URL)
    case text(String)
    case unsupported
  }

  /// One extension item: its own text and its attachments. Providers can be used from any thread.
  struct SharedItem: @unchecked Sendable {
    var text: String?
    var attachments: [NSItemProvider] = []
  }

  static func read(_ items: [SharedItem]) async -> Reading {
    var attachments: [Attachment] = []
    var texts: [String] = []
    for item in items {
      let own = item.attachments.map(classify)
      attachments += own
      // An app may give a text file's text next to the file too. It goes once, as the file.
      if let text = item.text, await !isContent(text, ofFileIn: own) { texts.append(text) }
    }
    // Read together, kept in the order they were shared.
    let pieces = await withTaskGroup(of: (Int, Piece).self) { group in
      for (index, attachment) in attachments.enumerated() {
        group.addTask { await (index, piece(attachment)) }
      }
      var pieces = [Piece](repeating: .unsupported, count: attachments.count)
      for await (index, piece) in group { pieces[index] = piece }
      return pieces
    }

    var reading = Reading()
    func add(text: String) {
      let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
      if !trimmed.isEmpty, !reading.content.texts.contains(trimmed) { reading.content.texts.append(trimmed) }
    }
    texts.forEach(add(text:))
    for piece in pieces {
      switch piece {
      case let .file(file):
        if reading.content.files.count < maximumFiles { reading.content.files.append(file) } else { reading.skippedFiles += 1 }
      case let .link(link):
        if reading.content.links.contains(link) { continue }
        if reading.content.links.count < maximumLinks { reading.content.links.append(link) } else { reading.skippedLinks += 1 }
      case let .text(text): add(text: text)
      case .unsupported: reading.unsupported += 1
      }
    }
    return reading
  }

  private static func classify(_ provider: NSItemProvider) -> Attachment {
    let identifiers = provider.registeredTypeIdentifiers
    // Files shares a folder like any file, but there is nothing to send it as.
    if identifiers.contains(where: { UTType($0)?.conforms(to: .folder) == true }) { return .unsupported }
    if let file = ShareFileTypes.file(identifiers: identifiers, suggestedName: provider.suggestedName) {
      return .file(ShareFile(
        source: .provider(provider, typeIdentifier: file.typeIdentifier),
        suggestedName: provider.suggestedName,
        typeIdentifier: file.typeIdentifier,
        kind: file.kind
      ))
    }
    if provider.hasItemConformingToTypeIdentifier(UTType.url.identifier) { return .link(provider) }
    // Plain text before formatted text, whose markup nobody wants to send.
    let texts = identifiers.filter { UTType($0)?.conforms(to: .text) == true }
    let plain = texts.first { UTType($0)?.conforms(to: .plainText) == true }
    if let text = plain ?? texts.first { return .text(provider, typeIdentifier: text) }
    log.warning("Unsupported attachment types: \(identifiers)")
    return .unsupported
  }

  private static func piece(_ attachment: Attachment) async -> Piece {
    switch attachment {
    case let .file(file): return .file(file)
    case .unsupported: return .unsupported
    case let .link(provider):
      let item = await item(from: provider, typeIdentifier: UTType.url.identifier)
      guard case let .link(url)? = item else { return .unsupported }
      guard url.isFileURL else { return .link(url) }
      return .file(ShareFile(
        source: .url(url),
        suggestedName: provider.suggestedName,
        typeIdentifier: nil,
        kind: ShareFileTypes.kind(of: url, suggestedName: provider.suggestedName, typeIdentifier: nil)
      ))
    case let .text(provider, typeIdentifier):
      guard case let .text(text)? = await item(from: provider, typeIdentifier: typeIdentifier) else { return .unsupported }
      return .text(text)
    }
  }

  private static func isContent(_ text: String, ofFileIn attachments: [Attachment]) async -> Bool {
    let text = text.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !text.isEmpty else { return false }
    for case let .file(file) in attachments {
      guard case let .provider(provider, typeIdentifier) = file.source, UTType(typeIdentifier)?.conforms(to: .text) == true,
            case let .text(content)? = await item(from: provider, typeIdentifier: typeIdentifier)
      else { continue }
      if content.trimmingCharacters(in: .whitespacesAndNewlines) == text { return true }
    }
    return false
  }

  private enum Item: Sendable {
    case link(URL)
    case text(String)
  }

  private static func item(from provider: NSItemProvider, typeIdentifier: String) async -> Item? {
    let isLink = typeIdentifier == UTType.url.identifier
    let load = ShareProviderLoad<Item?>()
    do {
      return try await load.value(patience: itemTimeout) { load in
        provider.loadItem(forTypeIdentifier: typeIdentifier, options: nil) { item, error in
          if let error { log.error("Couldn't read an attachment (\(typeIdentifier))", error: error) }
          load.finish(.success(isLink ? link(from: item).map(Item.link) : text(from: item, typeIdentifier: typeIdentifier).map(Item.text)))
        }
        return nil
      }
    } catch {
      return nil
    }
  }

  static func link(from item: (any NSSecureCoding)?) -> URL? {
    let url: URL? = switch item {
    case let url as URL: url
    case let text as String: URL(string: text.trimmingCharacters(in: .whitespacesAndNewlines))
    case let data as Data: URL(dataRepresentation: data, relativeTo: nil)
    default: nil
    }
    return url?.scheme == nil ? nil : url
  }

  static func text(from item: (any NSSecureCoding)?, typeIdentifier: String) -> String? {
    switch item {
    case let text as String: return text
    case let text as NSAttributedString: return text.string
    case let data as Data:
      if UTType(typeIdentifier)?.conforms(to: .rtf) == true {
        return try? NSAttributedString(
          data: data, options: [.documentType: NSAttributedString.DocumentType.rtf], documentAttributes: nil
        ).string
      }
      return String(data: data, encoding: .utf8)
    // Some apps share text as a file.
    case let url as URL where url.isFileURL: return try? String(contentsOf: url, encoding: .utf8)
    default: return nil
    }
  }
}
