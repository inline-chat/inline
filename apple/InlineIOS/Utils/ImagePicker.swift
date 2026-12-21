import SwiftUI
import UIKit

struct ImagePicker: UIViewControllerRepresentable {
  var sourceType: UIImagePickerController.SourceType
  var completion: (UIImage) -> Void
    
  func makeUIViewController(context: Context) -> UIImagePickerController {
    let picker = UIImagePickerController()
    picker.sourceType = sourceType
    picker.delegate = context.coordinator
    return picker
  }
    
  func updateUIViewController(_ uiViewController: UIImagePickerController, context: Context) {}
    
  func makeCoordinator() -> Coordinator {
    Coordinator(self)
  }
    
  class Coordinator: NSObject, UINavigationControllerDelegate, UIImagePickerControllerDelegate {
    let parent: ImagePicker
        
    init(_ parent: ImagePicker) {
      self.parent = parent
    }
        
    func imagePickerController(
      _ picker: UIImagePickerController,
      didFinishPickingMediaWithInfo info: [UIImagePickerController.InfoKey: Any]
    ) {
      if let image = transparentImage(info) ?? info[.originalImage] as? UIImage {
        parent.completion(image)
      }
      picker.dismiss(animated: true)
    }

    /// A PNG read from its own file, since `.originalImage` may come flattened onto a background.
    private func transparentImage(_ info: [UIImagePickerController.InfoKey: Any]) -> UIImage? {
      guard let url = info[.imageURL] as? URL, url.pathExtension.lowercased() == "png",
            let data = try? Data(contentsOf: url)
      else { return nil }
      return UIImage(data: data)
    }

    func imagePickerControllerDidCancel(_ picker: UIImagePickerController) {
      picker.dismiss(animated: true)
    }
  }
}
