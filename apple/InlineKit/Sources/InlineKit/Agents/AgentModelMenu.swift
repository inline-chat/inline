import Foundation

/// An Agent's models as the Mac's menus list them: the current ones first, the
/// rest under "More models", each by name alone.
///
/// The newest version of each model family is current, going by the names. A
/// variant of another model in the list ("GPT-6.1 Sol Fast" next to
/// "GPT-6.1 Sol") is not. The Agent's default always is. A short list is shown
/// whole.
public struct AgentModelMenu: Equatable, Sendable {
  public struct Item: Identifiable, Equatable, Sendable {
    public let id: String
    public let title: String
    /// Marked "Default" next to its name, unless the name already says so.
    public let isDefault: Bool
    public let isSelected: Bool
  }

  public let current: [Item]
  public let more: [Item]

  static let shortListCount = 6

  public init(models: [AgentModelConfigurationOption], defaultID: String?, selectedID: String?) {
    // Claude lists its default model twice, as the default and by itself. They
    // are one row, the default's. Any other two models of one name stay two.
    var rows: [Row] = []
    for model in models {
      let row = Row(model)
      if row.provider.isEmpty, let index = rows.firstIndex(where: {
        $0.model.label == model.label && $0.provider.isEmpty && (model.id == defaultID || $0.model.id == defaultID)
      }) {
        if model.id == defaultID { rows[index].model = model }
        if model.id == selectedID { rows[index].isSelected = true }
      } else {
        rows.append(row)
        if model.id == selectedID { rows[rows.count - 1].isSelected = true }
      }
    }

    func item(_ row: Row) -> Item {
      let isShared = rows.contains { $0.model.label == row.model.label && $0.provider != row.provider }
      return Item(
        id: row.model.id,
        title: isShared && !row.provider.isEmpty ? "\(row.model.label) (\(row.provider))" : row.model.label,
        isDefault: row.model.id == defaultID && !row.model.label.lowercased().hasPrefix("default"),
        isSelected: row.isSelected
      )
    }

    guard rows.count > Self.shortListCount else {
      current = rows.map(item)
      more = []
      return
    }
    let isCurrent = rows.enumerated().map { index, row in
      row.model.id == defaultID || !rows.enumerated().contains { otherIndex, other in
        other.replaces(row, isListedFirst: otherIndex < index)
      }
    }
    current = zip(rows, isCurrent).filter(\.1).map { item($0.0) }
    more = zip(rows, isCurrent).filter { !$0.1 }.map { item($0.0) }
  }
}

/// A model's name taken apart: "GPT-6.1 Sol" is version 6.1 of "gpt sol".
private struct Row {
  var model: AgentModelConfigurationOption
  var isSelected = false
  /// What comes before the slash in "openai/gpt-6.1-sol"; empty for an Agent
  /// with models from one provider.
  let provider: String
  let family: [String]
  let version: [Int]

  init(_ model: AgentModelConfigurationOption) {
    self.model = model
    provider = model.id.contains("/") ? String(model.id.prefix { $0 != "/" }) : ""
    var name = model.label
    if !provider.isEmpty, name.hasSuffix(" (\(provider))") { name.removeLast(provider.count + 3) }
    // A longer number is a date, and one with a letter after it ("70B", "4o")
    // is part of the name.
    if let match = name.firstMatch(of: #/(?:^|[^0-9])([0-9]{1,3}(?:[.\-][0-9]{1,3})*)(?![0-9A-Za-z])/#) {
      let number = match.output.1
      version = number.split { $0 == "." || $0 == "-" }.compactMap { Int($0) }
      name.removeSubrange(number.startIndex..<number.endIndex)
    } else {
      version = []
    }
    family = name.lowercased()
      .split { !$0.isLetter && !$0.isNumber }
      .filter { $0.contains(where: \.isLetter) }
      .map(String.init)
  }

  func replaces(_ other: Row, isListedFirst: Bool) -> Bool {
    guard provider == other.provider, !version.isEmpty, !other.version.isEmpty else { return false }
    if family == other.family {
      return version == other.version ? isListedFirst : other.version.lexicographicallyPrecedes(version)
    }
    return version == other.version && family.count < other.family.count && other.family.starts(with: family)
  }
}
