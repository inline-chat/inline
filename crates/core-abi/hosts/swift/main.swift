/// Replays every script of `conformance/realtime` through the shared core, then times it.
import Foundation

struct Script {
  var name: String
  var start: Data
  var steps: [(line: Data, expected: [String: Any])]
}

func data(_ value: [String: Any]) throws -> Data {
  try JSONSerialization.data(withJSONObject: value)
}

let directory = URL(filePath: CommandLine.arguments[1])
let scripts = try FileManager.default.contentsOfDirectory(atPath: directory.path)
  .filter { $0.hasSuffix(".json") }.sorted()
  .map { name in
    let file = try Data(contentsOf: directory.appending(path: name))
    guard var script = try JSONSerialization.jsonObject(with: file) as? [String: Any],
          let steps = script.removeValue(forKey: "steps") as? [[String: Any]]
    else { throw CocoaError(.fileReadCorruptFile) }
    return try Script(name: name, start: data(script), steps: steps.map { step in
      var expected: [String: Any] = ["out": step["out"] ?? []]
      expected["id"] = step["id"]
      let take = (step["out"] as? [Any])?.count ?? 0
      return try (data(["at": step["at"] ?? 0, "do": step["do"] ?? [], "take": take]), expected)
    })
  }

for script in scripts {
  let core = try SharedCore(start: script.start)
  for (index, step) in script.steps.enumerated() {
    let answer = try core.step(step.line)
    guard NSDictionary(dictionary: answer).isEqual(to: step.expected) else {
      print("\(script.name), step \(index):\n  expected \(step.expected)\n  got      \(answer)")
      exit(1)
    }
  }
}

let count = scripts.reduce(0) { $0 + $1.steps.count }
let rounds = 20
let time = try ContinuousClock().measure {
  for _ in 0 ..< rounds {
    for script in scripts {
      let core = try SharedCore(start: script.start)
      for step in script.steps { _ = core.stepBytes(step.line) }
    }
  }
}
let step = (time / .microseconds(1) / Double(count * rounds)).formatted(.number.precision(.fractionLength(1)))
print("swift: \(scripts.count) scripts, \(count) steps are right; \(step) µs a step")
