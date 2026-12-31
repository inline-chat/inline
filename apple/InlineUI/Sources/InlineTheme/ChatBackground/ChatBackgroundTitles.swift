import Foundation

public extension ChatBackgroundOptions {
  /// What the row that opens the choices says is on.
  var title: String { paint == .none && symbols != .none ? symbols.title : paint.title }
}

/// The three rows of choices.
public enum ChatBackgroundRowTitle {
  public static var pattern: String { String(localized: "Pattern", comment: "Small drawings over a chat background") }
  public static var gradient: String { String(localized: "Gradient", comment: "Chat backgrounds of several colors") }
  public static var solid: String {
    String(localized: "chatBackground.solid", defaultValue: "Solid", comment: "Chat backgrounds of one color")
  }
}

// Words with another meaning elsewhere in the apps have their own key: "Play" is also a button.

public extension ChatBackgroundPaint {
  var title: String {
    switch self {
    case .none: String(localized: "chatBackground.plain", defaultValue: "Plain", comment: "No chat background")
    case .sky: String(localized: "Sky", comment: "Chat background color")
    case .mint: String(localized: "Mint", comment: "Chat background color")
    case .sage: String(localized: "Sage", comment: "Chat background color, the herb")
    case .sand: String(localized: "Sand", comment: "Chat background color")
    case .peach: String(localized: "Peach", comment: "Chat background color")
    case .rose: String(localized: "Rose", comment: "Chat background color, the flower")
    case .lilac: String(localized: "Lilac", comment: "Chat background color")
    case .slate: String(localized: "Slate", comment: "Chat background color, the gray stone")
    case .custom: String(localized: "Custom")
    case .accent: String(localized: "Theme")
    case .dawn: String(localized: "Dawn", comment: "Chat background gradient")
    case .lagoon: String(localized: "Lagoon", comment: "Chat background gradient")
    case .meadow: String(localized: "Meadow", comment: "Chat background gradient")
    case .candy: String(localized: "Candy", comment: "Chat background gradient")
    case .nebula: String(localized: "Nebula", comment: "Chat background gradient")
    case .ember: String(localized: "Ember", comment: "Chat background gradient, a glowing coal")
    case .dusk: String(localized: "Dusk", comment: "Chat background gradient")
    case .bay: String(localized: "Bay", comment: "Chat background gradient, by the sea")
    case .dunes: String(localized: "Dunes", comment: "Chat background gradient")
    case .hills: String(localized: "Hills", comment: "Chat background gradient")
    case .canyon: String(localized: "Canyon", comment: "Chat background gradient")
    case .photo: String(localized: "Your Photo", comment: "The person's own photo as the chat background")
    }
  }
}

public extension ChatBackgroundSymbols {
  var title: String {
    switch self {
    case .none: String(localized: "None")
    case .doodles: String(localized: "Doodles", comment: "Chat background pattern")
    case .nature: String(localized: "Nature", comment: "Chat background pattern")
    case .food: String(localized: "Food", comment: "Chat background pattern")
    case .play: String(localized: "chatBackground.play", defaultValue: "Play", comment: "Chat background pattern of games, music and sports")
    case .travel: String(localized: "Travel", comment: "Chat background pattern")
    case .weather: String(localized: "Weather", comment: "Chat background pattern")
    case .code: String(localized: "chatBackground.code", defaultValue: "Code", comment: "Chat background pattern of programming symbols")
    }
  }
}
