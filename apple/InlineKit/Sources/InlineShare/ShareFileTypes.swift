import Foundation
import InlineKit
import UniformTypeIdentifiers

/// Decides from a provider's registered types, its suggested name and the file itself what a
/// shared attachment is.
enum ShareFileTypes {
  /// The type to load a file as, and what it is. Nil: the attachment is a link or text.
  static func file(
    identifiers: [String],
    suggestedName: String?
  ) -> (typeIdentifier: String, kind: ShareFileKind)? {
    let types: [(identifier: String, type: UTType)] = identifiers.compactMap { identifier in
      UTType(identifier).map { (identifier, $0) }
    }
    func first(_ type: UTType) -> String? { types.first { $0.type.conforms(to: type) }?.identifier }

    let named = suggestedName.flatMap(declaredType(forName:))
    // "report.pages" says more than the preview image an app registers next to it.
    let isNamedAsDocument = named.map { !$0.conforms(to: .image) && !$0.conforms(to: .movie) } ?? false

    if let fileURL = first(.fileURL) {
      if first(.pdf) != nil || isNamedAsDocument { return (fileURL, .document) }
      if first(.movie) != nil { return (fileURL, .video) }
      if first(.image) != nil { return (fileURL, .photo) }
      return (fileURL, .document)
    }
    if let pdf = first(.pdf) { return (pdf, .document) }
    if let movie = first(.movie) { return (movie, .video) }
    if !isNamedAsDocument, let image = first(.image) { return (image, .photo) }
    // Contacts and calendar events are text underneath, but nobody means to send that text. A
    // Wallet pass doesn't say it is data.
    if let card = first(.vCard) ?? first(.calendarEvent) ?? identifiers.first(where: cardIdentifiers.contains) {
      return (card, .document)
    }

    let hasLink = first(.url) != nil
    // So is a table. Next to a link it is only another way to say the link, as other text is.
    if !hasLink, let table = first(.delimitedText) { return (table, .document) }
    // Text named as what it is, such as "notes.txt", is that file. A title such as "About node.js"
    // names something else.
    if !hasLink, let named, named.conforms(to: .text), let text = first(named) { return (text, .document) }
    let hasText = first(.text) != nil
    let data = types.first { entry in
      entry.type.conforms(to: .data) &&
        ![UTType.text, .url, .image, .movie].contains { entry.type.conforms(to: $0) }
    }
    if let data, !hasLink, !hasText || named != nil { return (data.identifier, .document) }
    return nil
  }

  /// What a file on disk is, by its bytes, its name, then what the sharing app called it.
  static func kind(of url: URL, suggestedName: String?, typeIdentifier: String?) -> ShareFileKind {
    // Matroska has no type of its own on iOS; its first bytes say what it is.
    if VideoCompressor.isWebM(url) { return .video }
    if let named = suggestedName.flatMap(declaredType(forName:)) { return kind(of: named) }
    let types = [
      try? url.resourceValues(forKeys: [.contentTypeKey]).contentType,
      typeIdentifier.flatMap { UTType($0) },
      declaredType(forName: url.lastPathComponent),
    ]
    return types.compactMap(\.self).map(kind(of:)).first { $0 != .document } ?? .document
  }

  static func mimeType(typeIdentifier: String?, name: String, fileURL: URL?) -> String {
    let types = [
      typeIdentifier.flatMap { UTType($0) },
      UTType(filenameExtension: (name as NSString).pathExtension),
      try? fileURL?.resourceValues(forKeys: [.contentTypeKey]).contentType,
    ]
    return types.lazy.compactMap { $0?.preferredMIMEType }.first ?? "application/octet-stream"
  }

  static func isGIF(name: String, typeIdentifier: String?) -> Bool {
    if let type = typeIdentifier.flatMap({ UTType($0) }), type.conforms(to: .gif) { return true }
    return (name as NSString).pathExtension.lowercased() == "gif"
  }

  private static let cardIdentifiers: Set = ["com.apple.ical.ics", "com.apple.pkpass"]

  private static func kind(of type: UTType) -> ShareFileKind {
    if type.conforms(to: .pdf) { return .document }
    if type.conforms(to: .movie) { return .video }
    if type.conforms(to: .image) { return .photo }
    return .document
  }

  /// The type a name's extension stands for. "Screenshot at 10.42" has no extension: the system
  /// makes up a type for "42", which says nothing about the file.
  private static func declaredType(forName name: String) -> UTType? {
    let fileExtension = (name as NSString).pathExtension
    guard !fileExtension.isEmpty,
          let type = UTType(filenameExtension: fileExtension), !type.isDynamic
    else { return nil }
    return type
  }
}

enum ShareFileNames {
  /// A safe name with an extension: the sharing app's, else the file's own, else a made-up one.
  static func name(suggested: String?, fileURL: URL?, typeIdentifier: String?) -> String {
    let given = safe(suggested ?? "")
    var own = safe(fileURL?.lastPathComponent ?? "")
    if ["tmp", "temp"].contains((own as NSString).pathExtension.lowercased()) { own = (own as NSString).deletingPathExtension }
    var name = [given, own].first { !$0.isEmpty } ?? UUID().uuidString

    let typeExtension = typeIdentifier.flatMap { UTType($0)?.preferredFilenameExtension }
    let current = (name as NSString).pathExtension
    if current.isEmpty || UTType(filenameExtension: current)?.isDynamic != false, let added = {
      let contentType = try? fileURL?.resourceValues(forKeys: [.contentTypeKey]).contentType
      let known = contentType.flatMap { $0.isDynamic ? nil : $0.preferredFilenameExtension }
      return known ?? typeExtension
    }(), added.lowercased() != current.lowercased() {
      name += ".\(added)"
    } else if given.isEmpty, let typeExtension, let type = typeIdentifier.flatMap({ UTType($0) }),
              UTType(filenameExtension: current)?.conforms(to: type) != true
    {
      // The provider's own file name, such as a temporary one, whose extension says nothing of
      // what the sharing app says the file is.
      name = (name as NSString).deletingPathExtension + ".\(typeExtension)"
    }
    return name
  }

  static func replacingExtension(of name: String, with fileExtension: String, fallback: String) -> String {
    let stem = (name as NSString).deletingPathExtension
    let bare = fileExtension.hasPrefix(".") ? String(fileExtension.dropFirst()) : fileExtension
    return "\(stem.isEmpty ? fallback : stem).\(bare)"
  }

  private static let maximumLength = 180

  /// `CharacterSet.controlCharacters` also holds the joiners inside Persian words and emoji, which
  /// have to stay. Marks that turn the writing direction around can hide a file's real extension.
  private static func isUnsafe(_ scalar: Unicode.Scalar) -> Bool {
    switch scalar.value {
      case 0x2F, 0x5C, 0x202A ... 0x202E, 0x2066 ... 0x2069: true
      default: scalar.properties.generalCategory == .control
    }
  }

  private static func safe(_ value: String) -> String {
    let replaced = value.unicodeScalars
      .map { isUnsafe($0) ? "_" : String($0) }
      .joined()
      .trimmingCharacters(in: .whitespacesAndNewlines)
    guard !replaced.isEmpty, replaced != ".", replaced != ".." else { return "" }
    guard replaced.count > maximumLength else { return replaced }

    let name = replaced as NSString
    let fileExtension = name.pathExtension
    guard !fileExtension.isEmpty, fileExtension.count < 32 else { return String(replaced.prefix(maximumLength)) }
    return "\(name.deletingPathExtension.prefix(maximumLength - fileExtension.count - 1)).\(fileExtension)"
  }
}
