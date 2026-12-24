import Contacts
import SwiftUI
import UniformTypeIdentifiers

/// Opens the system share sheet with what the launch arguments name, so a scenario can share any
/// mix of things without driving another app: `share photos:12`, `share text:Hi url:https://…`,
/// `share file:/host/path.pdf`, or what only an item provider can describe (see `provider`).
/// Shows "done completed=true" when it closes.
struct ShareSheetHost: View {
  let arguments: [String]
  @State private var isPresented = false
  @State private var result = "sharing"

  var body: some View {
    Text(result)
      .onAppear { isPresented = true }
      .sheet(isPresented: $isPresented) {
        ShareSheet(arguments: arguments) { completed, error in
          let code = error.map { " error=\(($0 as NSError).domain) \(($0 as NSError).code)" } ?? ""
          result = "done completed=\(completed)\(code)"
          isPresented = false
        }
      }
  }
}

private struct ShareSheet: UIViewControllerRepresentable {
  let arguments: [String]
  let onDone: (Bool, Error?) -> Void

  func makeUIViewController(context: Context) -> UIActivityViewController {
    let providers = arguments.compactMap(Self.provider)
    let controller = if !providers.isEmpty {
      UIActivityViewController(activityItemsConfiguration: UIActivityItemsConfiguration(itemProviders: providers))
    } else {
      UIActivityViewController(activityItems: arguments.flatMap(Self.items), applicationActivities: nil)
    }
    controller.completionWithItemsHandler = { _, completed, _, error in onDone(completed, error) }
    return controller
  }

  func updateUIViewController(_: UIActivityViewController, context _: Context) {}

  private static func items(_ argument: String) -> [Any] {
    let parts = argument.split(separator: ":", maxSplits: 1).map(String.init)
    let value = parts.count > 1 ? parts[1] : ""
    switch parts[0] {
    case "photos": return (1 ... (Int(value) ?? 1)).map(photo)
    case "file": return [URL(fileURLWithPath: value)]
    case "url": return URL(string: value).map { [$0] } ?? []
    case "text": return [value]
    default: return []
    }
  }

  /// `contact`, `textfile:notes.txt` (offered as text only, without a link to the file), `table`
  /// (CSV in a string, unnamed), `slowlink:130` (a link to a file, handed over after so many seconds).
  private static func provider(_ argument: String) -> NSItemProvider? {
    let parts = argument.split(separator: ":", maxSplits: 1).map(String.init)
    let value = parts.count > 1 ? parts[1] : ""
    let file = FileManager.default.temporaryDirectory.appendingPathComponent(parts[0] == "slowlink" ? "slow.txt" : value)
    switch parts[0] {
    case "contact": return contact()
    case "textfile":
      try? Data("One\nTwo\n".utf8).write(to: file)
      let provider = NSItemProvider(contentsOf: file)
      provider?.suggestedName = value
      return provider
    case "table": return NSItemProvider(item: "a,b\n1,2\n" as NSString, typeIdentifier: UTType.commaSeparatedText.identifier)
    case "slowlink":
      try? Data("Late\n".utf8).write(to: file)
      let provider = NSItemProvider()
      provider.suggestedName = file.lastPathComponent
      provider.registerItem(forTypeIdentifier: UTType.fileURL.identifier) { completion, _, _ in
        // Not a sleep: the handler can run on the main thread, which the share sheet needs.
        DispatchQueue.global().asyncAfter(deadline: .now() + (Double(value) ?? 0)) { completion?(file as NSURL, nil) }
      }
      return provider
    default: return nil
    }
  }

  /// A numbered 12 MP picture, about what a camera makes.
  private static func photo(_ number: Int) -> URL {
    let format = UIGraphicsImageRendererFormat()
    format.scale = 1
    let size = CGSize(width: 4_032, height: 3_024)
    let data = UIGraphicsImageRenderer(size: size, format: format).jpegData(withCompressionQuality: 0.9) { context in
      UIColor(hue: CGFloat(number % 12) / 12, saturation: 0.6, brightness: 0.9, alpha: 1).setFill()
      context.fill(CGRect(origin: .zero, size: size))
      ("\(number)" as NSString).draw(at: CGPoint(x: 1_400, y: 700), withAttributes: [
        .font: UIFont.boldSystemFont(ofSize: 1_300), .foregroundColor: UIColor.white,
      ])
    }
    let url = FileManager.default.temporaryDirectory.appendingPathComponent("IMG_\(number).jpg")
    try? data.write(to: url)
    return url
  }

  /// The way Contacts shares a card.
  private static func contact() -> NSItemProvider {
    let contact = CNMutableContact()
    contact.givenName = "Kate"
    contact.familyName = "Bell"
    contact.phoneNumbers = [CNLabeledValue(label: CNLabelPhoneNumberMobile, value: CNPhoneNumber(stringValue: "555-0100"))]
    let provider = NSItemProvider()
    provider.suggestedName = "Kate Bell"
    provider.registerDataRepresentation(forTypeIdentifier: UTType.vCard.identifier, visibility: .all) { completion in
      completion(try? CNContactVCardSerialization.data(with: [contact]), nil)
      return nil
    }
    return provider
  }
}
