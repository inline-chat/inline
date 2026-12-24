import Testing

@testable import InlineKit

@Suite("Agent model menu")
struct AgentModelMenuTests {
  /// Names in the agent's own order; each name stands for its ID too, with a
  /// provider in front where one is given.
  private func menu(_ names: [String], provider: String? = nil, defaultName: String? = nil) -> AgentModelMenu {
    func id(_ name: String) -> String { provider.map { "\($0)/\(name)" } ?? name }
    return AgentModelMenu(
      models: names.map { AgentModelConfigurationOption(id: id($0), label: $0, description: nil) },
      defaultID: defaultName.map(id),
      selectedID: nil
    )
  }

  @Test("Claude shows the newest of each family, and its default once")
  func claude() {
    let names = [
      "Fable 5.2", "Sonnet 5.6", "Haiku 5.5", "Opus 5.5", "Sonnet 5.5", "Fable 5.1", "Haiku 4.5", "Sonnet 5",
      "Opus 5", "Fable 5", "Opus 4.8", "Opus 4.7", "Opus 4.6",
    ]
    let models = [("default", "Opus 5.6"), ("opus", "Opus 5.6")] + names.map { ($0, $0) }
    func menu(selectedID: String) -> AgentModelMenu {
      AgentModelMenu(
        models: models.map { AgentModelConfigurationOption(id: $0.0, label: $0.1, description: "For everything") },
        defaultID: "default",
        selectedID: selectedID
      )
    }

    let onDefault = menu(selectedID: "default")
    #expect(onDefault.current.map(\.title) == ["Opus 5.6", "Fable 5.2", "Sonnet 5.6", "Haiku 5.5"])
    #expect(onDefault.current.map(\.id).first == "default")
    #expect(onDefault.current.map(\.isDefault) == [true, false, false, false])
    #expect(onDefault.current.map(\.isSelected) == [true, false, false, false])
    #expect(onDefault.more.map(\.title) == Array(names.dropFirst(3)))

    // The default's twin, picked before on another device, is the same row.
    #expect(menu(selectedID: "opus").current.map(\.isSelected) == [true, false, false, false])

    let onOlder = menu(selectedID: "Sonnet 5")
    #expect(onOlder.current.filter(\.isSelected).isEmpty)
    #expect(onOlder.more.filter(\.isSelected).map(\.title) == ["Sonnet 5"])
  }

  @Test("Codex shows the newest of each family, and an older default")
  func codex() {
    let names = [
      "GPT-6.3-Astra", "GPT-6.2-Astra", "GPT-6.2-Sol", "GPT-6.1 Terra", "GPT-6.1-Sol", "GPT-6-Astra", "GPT-6-Sol",
      "GPT-6-Luna", "GPT-5.6-Luna",
    ]
    let newest = ["GPT-6.3-Astra", "GPT-6.2-Sol", "GPT-6.1 Terra", "GPT-6-Luna"]
    #expect(menu(names, defaultName: "GPT-6.3-Astra").current.map(\.title) == newest)
    // The order of the list doesn't matter; Pi's is alphabetical.
    #expect(Set(menu(names.reversed()).current.map(\.title)) == Set(newest))
    #expect(
      menu(names, defaultName: "GPT-6-Sol").current.map(\.title)
        == ["GPT-6.3-Astra", "GPT-6.2-Sol", "GPT-6.1 Terra", "GPT-6-Sol", "GPT-6-Luna"]
    )
  }

  @Test("a variant of a listed model goes under More models")
  func variants() {
    let openAI = menu([
      "GPT-6.1 Terra (openai)", "GPT-6.1 Terra Fast (openai)", "GPT-6.1 Sol (openai)", "GPT-6.1 Sol Fast (openai)",
      "GPT-6 Sol (openai)", "GPT-6 Luna (openai)", "GPT-5.5 (openai)", "GPT-5.5 Fast (openai)",
    ], provider: "openai")
    #expect(
      openAI.current.map(\.title)
        == ["GPT-6.1 Terra (openai)", "GPT-6.1 Sol (openai)", "GPT-6 Luna (openai)", "GPT-5.5 (openai)"]
    )
    let others = menu([
      "MiMo-V2.6-Pro", "MiMo-V2.6-Pro-UltraSpeed", "MiMo-V2.5-Pro", "Hy4 flash", "Hy3 flash", "Big Pickle", "gpt-oss-120b",
      "claude-opus-4-8", "claude-opus-4-20250514",
    ])
    #expect(others.current.map(\.title) == ["MiMo-V2.6-Pro", "Hy4 flash", "Big Pickle", "gpt-oss-120b", "claude-opus-4-8"])
  }

  @Test("providers keep their own models, named apart where they share a name")
  func providers() {
    let ids = [
      "anthropic/opus-5.6", "openrouter/opus-5.6", "anthropic/opus-5.5", "openrouter/opus-5.5", "anthropic/haiku-5.5",
      "anthropic/haiku-4.5", "openrouter/iceman",
    ]
    let menu = AgentModelMenu(
      models: ids.map {
        AgentModelConfigurationOption(id: $0, label: String($0.split(separator: "/")[1]), description: nil)
      },
      defaultID: nil,
      selectedID: nil
    )
    #expect(
      menu.current.map(\.title) == ["opus-5.6 (anthropic)", "opus-5.6 (openrouter)", "haiku-5.5", "iceman"]
    )
    #expect(menu.more.count == 3)
  }

  @Test("two models of one name from one provider both stay in the menu", arguments: [nil, "openrouter/a/opus-5.6"])
  func sameName(defaultID: String?) {
    let menu = AgentModelMenu(
      models: ["openrouter/a/opus-5.6", "openrouter/b/opus-5.6"].map {
        AgentModelConfigurationOption(id: $0, label: "Opus 5.6", description: nil)
      },
      defaultID: defaultID,
      selectedID: "openrouter/b/opus-5.6"
    )
    #expect(menu.current.map(\.isSelected) == [false, true])
  }

  @Test("a short list is shown whole")
  func shortList() {
    let names = ["Opus 5.6", "Opus 5.5", "Opus 5", "Haiku 5.5", "Haiku 4.5", "Fable 5"]
    #expect(menu(names).current.map(\.title) == names)
    #expect(menu(names).more.isEmpty)
    #expect(menu([]).current.isEmpty)
  }

  @Test("a default named so isn't marked twice")
  func namedDefault() {
    let menu = menu(["Default (recommended)", "Opus 5.6"], defaultName: "Default (recommended)")
    #expect(menu.current.filter(\.isDefault).isEmpty)
  }
}
