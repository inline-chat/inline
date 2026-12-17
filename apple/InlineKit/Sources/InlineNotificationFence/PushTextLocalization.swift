import Foundation

/// How the server says a push field was built: the English format and its arguments
/// (server/src/modules/notifications/pushText.ts). The format is also its key in the app's String Catalog.
public struct PushTextLoc: Decodable, Equatable, Sendable {
  public let key: String
  public let args: [String]?

  public init(key: String, args: [String]? = nil) {
    self.key = key
    self.args = args
  }
}

/// Server push text arrives in English. When it carries the format it came from, the notification
/// extension shows it in the reader's language instead.
public enum PushTextLocalization {
  /// The containing app's bundle, from an app extension: the catalogs live in the app.
  public static let appBundle: Bundle = {
    let appURL = Bundle.main.bundleURL.deletingLastPathComponent().deletingLastPathComponent()
    return Bundle(url: appURL) ?? .main
  }()

  /// Replaces the English rendered from `loc` at the end of `english` with its translation.
  /// A sender prefix ("Dena: 🖼️ Photo") is kept. Truncated text, or a key without a translation, stays English.
  public static func localize(_ english: String, loc: PushTextLoc?, bundle: Bundle = appBundle) -> String {
    localize(english, loc: loc) { key in
      let translated = bundle.localizedString(forKey: key, value: key, table: nil)
      return translated == key ? nil : translated
    }
  }

  public static func localize(_ english: String, loc: PushTextLoc?, translate: (String) -> String?) -> String {
    guard let loc else { return english }
    let args = loc.args ?? []
    guard let rendered = format(loc.key, args),
          english.hasSuffix(rendered),
          let translated = translate(loc.key),
          let localized = format(translated, args)
    else { return english }
    return String(english.dropLast(rendered.count)) + localized
  }

  /// Fills `%@`, `%n$@` and `%%` from `args` without `String(format:)`, which reads past the
  /// arguments when a format asks for more than the server sent. Nil for a missing argument or any
  /// other specifier, so a bad key or translation leaves the English text.
  static func format(_ format: String, _ args: [String]) -> String? {
    guard !args.isEmpty else { return format }
    var result = ""
    var nextArgument = 0
    var index = format.startIndex
    while index < format.endIndex {
      let character = format[index]
      index = format.index(after: index)
      guard character == "%" else {
        result.append(character)
        continue
      }
      guard index < format.endIndex else { return nil }
      if format[index] == "%" {
        result.append("%")
        index = format.index(after: index)
        continue
      }
      var digits = ""
      while index < format.endIndex, let digit = format[index].wholeNumberValue, format[index].isASCII {
        digits.append(String(digit))
        index = format.index(after: index)
      }
      var position: Int?
      if !digits.isEmpty {
        guard index < format.endIndex, format[index] == "$", let number = Int(digits), number >= 1 else { return nil }
        position = number - 1
        index = format.index(after: index)
      }
      guard index < format.endIndex, format[index] == "@" else { return nil }
      index = format.index(after: index)
      let argument = position ?? nextArgument
      if position == nil { nextArgument += 1 }
      guard args.indices.contains(argument) else { return nil }
      result += args[argument]
    }
    return result
  }
}
