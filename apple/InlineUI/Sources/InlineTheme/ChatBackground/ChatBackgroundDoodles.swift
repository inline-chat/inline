import CoreGraphics
import Foundation

/// Small line drawings from a working day, each in a 24-point box. `M`, `L`, `C` and `Z` as in SVG, `O` a circle
/// (center, radius).
enum ChatBackgroundDoodles {
  static func paths() -> [CGPath] { sources.map(parse) }

  private static let sources = [
    // Mug with steam
    "M4 10 L16 10 L15.2 18.4 C15 20 14 21 12.4 21 L7.6 21 C6 21 5 20 4.8 18.4 Z M16 12 C20.5 11.2 20.8 17 15.4 16.8 M8 7 C6.8 5.6 9.2 4.6 8 3 M12 7 C10.8 5.6 13.2 4.6 12 3",
    // Paper plane
    "M3 11.4 L21 3.4 L15.6 20.6 L11.4 13.4 Z M21 3.4 L11.4 13.4 L10.2 19.2 L13.2 16.4",
    // Pencil
    "M4 20 L5.4 14.8 L15.8 4.4 C17 3.2 18.4 3.4 19.4 4.4 C20.6 5.6 20.7 7 19.6 8.2 L9.2 18.6 Z M13.8 6.4 L17.6 10.2 M5.4 14.8 L9.2 18.6",
    // Bulb
    "M9 17 C9 14.4 5.6 13.4 5.6 9.2 C5.6 5.4 8.4 3 12 3 C15.6 3 18.4 5.4 18.4 9.2 C18.4 13.4 15 14.4 15 17 Z M9.6 20 L14.4 20 M12 17 L12 11.6 M9.8 9.6 L12 11.6 L14.2 9.6",
    // Speech bubble
    "M4 6.6 C4 5 5 4 6.6 4 L17.4 4 C19 4 20 5 20 6.6 L20 13.4 C20 15 19 16 17.4 16 L11 16 L6.6 20 L7 16 L6.6 16 C5 16 4 15 4 13.4 Z M8 8.4 L16 8.4 M8 11.8 L13 11.8",
    // Prompt
    "M3.4 7 C3.4 5.4 4.4 4.4 6 4.4 L18 4.4 C19.6 4.4 20.6 5.4 20.6 7 L20.6 17 C20.6 18.6 19.6 19.6 18 19.6 L6 19.6 C4.4 19.6 3.4 18.6 3.4 17 Z M7.4 9 L10.6 12 L7.4 15 M12.6 15 L16.6 15",
    // Branch
    "M7 8.2 L7 15.8 M17 8.2 C17 13 7 10.6 7 15.8 O7 6 2.2 O17 6 2.2 O7 18 2.2",
    // Paperclip
    "M17.6 11.2 L11 17.8 C9 19.8 6.4 19.4 5 18 C3.6 16.6 3.4 14 5.2 12.2 L12.6 4.8 C14 3.4 15.8 3.6 16.8 4.6 C17.8 5.6 18 7.4 16.6 8.8 L9.6 15.8 C8.8 16.6 8 16.4 7.5 15.9 C7 15.4 6.8 14.6 7.6 13.8 L13.6 7.8",
    // Star
    "M12 3.4 L14.5 9 L20.6 9.7 L16.1 13.8 L17.4 19.8 L12 16.7 L6.6 19.8 L7.9 13.8 L3.4 9.7 L9.5 9 Z",
    // Heart
    "M12 20 C4 14.6 3.2 11 3.6 8.4 C4.2 4.4 9.6 3.4 12 7.4 C14.4 3.4 19.8 4.4 20.4 8.4 C20.8 11 20 14.6 12 20 Z",
    // Bolt
    "M13.4 3 L5.6 13.4 L11 13.4 L10.2 21 L18.4 10.2 L12.8 10.2 Z",
    // Smile
    "O12 12 8.6 M8.4 14 C9.6 16.6 14.4 16.6 15.6 14 M9 9.2 L9 10 M15 9.2 L15 10",
    // Planet
    "O12 12 5.4 M7.4 14.8 C3.4 17.4 2 17.6 2.4 16.2 C3 14.4 6 11.8 6.8 11.2 M16.6 9.2 C20.6 6.6 22 6.4 21.6 7.8 C20.4 11 9.4 17.8 5.6 18",
    // Leaf sprig
    "M12 21 L12 8 M12 14 C7.6 14 5.4 11.6 5.2 7.6 C9.6 7.6 12 10 12 14 M12 10.4 C12 6.6 14.4 4.2 18.8 4 C18.8 8.2 16.4 10.4 12 10.4",
    // Cursor
    "M6 3.6 L18.6 11.6 L12.8 13 L16 19 L13.4 20.4 L10.2 14.4 L6 18.4 Z",
    // Cloud
    "M7 18.4 C3.8 18.4 2.8 16 3 14.4 C3.2 12.4 4.8 11.2 6.6 11.4 C6.8 8 9.2 6 12 6 C15 6 17 8 17.4 10.6 C20 10.6 21.2 12.4 21.2 14.4 C21.2 16.6 19.6 18.4 17.2 18.4 Z",
    // Hash
    "M9.6 4 L7.4 20 M16.6 4 L14.4 20 M4.6 9 L20 9 M4 15 L19.4 15",
    // Headphones
    "M4.4 15 L4.4 12.4 C4.4 7.6 7.8 4.4 12 4.4 C16.2 4.4 19.6 7.6 19.6 12.4 L19.6 15 M4.4 14 L7.6 14 L7.6 20 L6 20 C5 20 4.4 19.4 4.4 18.4 Z M19.6 14 L16.4 14 L16.4 20 L18 20 C19 20 19.6 19.4 19.6 18.4 Z",
    // Calendar with a check
    "M4 7 C4 5.8 4.8 5 6 5 L18 5 C19.2 5 20 5.8 20 7 L20 18 C20 19.2 19.2 20 18 20 L6 20 C4.8 20 4 19.2 4 18 Z M4 9.4 L20 9.4 M8 3 L8 6.4 M16 3 L16 6.4 M8.8 14.6 L11 16.8 L15.4 12.4",
    // Key
    "O8 16 4 M10.9 13.1 L19.4 4.6 M15.6 8.4 L18.6 11.4 M18 6 L20 8",
  ]

  private static func parse(_ source: String) -> CGPath {
    let path = CGMutablePath()
    var command: Character = "M"
    var numbers: [CGFloat] = []
    func flush() {
      switch (command, numbers.count) {
      case ("M", 2): path.move(to: CGPoint(x: numbers[0], y: numbers[1]))
      case ("L", 2): path.addLine(to: CGPoint(x: numbers[0], y: numbers[1]))
      case ("C", 6):
        path.addCurve(
          to: CGPoint(x: numbers[4], y: numbers[5]), control1: CGPoint(x: numbers[0], y: numbers[1]),
          control2: CGPoint(x: numbers[2], y: numbers[3])
        )
      case ("O", 3):
        path.addEllipse(in: CGRect(
          x: numbers[0] - numbers[2], y: numbers[1] - numbers[2], width: numbers[2] * 2, height: numbers[2] * 2
        ))
      case ("Z", 0): path.closeSubpath()
      default: break
      }
      numbers = []
    }
    for word in source.split(separator: " ") {
      var word = word
      if let first = word.first, first.isLetter {
        flush()
        command = first
        word = word.dropFirst()
        if word.isEmpty, command == "Z" { flush(); command = " " }
      }
      if let number = Double(word) { numbers.append(CGFloat(number)) }
    }
    flush()
    return path
  }
}
