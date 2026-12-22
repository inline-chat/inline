import Contacts
import SwiftUI
import UniformTypeIdentifiers

/// Opens the system share sheet with what the launch arguments name, so a scenario can share any
/// mix of things without driving another app: `share photos:12`, `share text:Hi url:https://…`,
/// `share file:/host/path.pdf`, `share contact`. Shows "done completed=true" when it closes.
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
    let controller = if arguments == ["contact"] {
      UIActivityViewController(activityItemsConfiguration: UIActivityItemsConfiguration(itemProviders: [Self.contact()]))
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
