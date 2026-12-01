import SwiftUI

/// A profile photo's stripped thumbnail, blurred as message photos draw theirs, for avatars to show
/// while a size loads. Rendering is shared and cached with message photos' thumbnails.
struct AvatarStrippedThumbnail: View {
  let bytes: Data

  var body: some View {
    Representable(bytes: bytes)
  }
}

#if os(iOS)
private struct Representable: UIViewRepresentable {
  let bytes: Data

  func makeUIView(context: Context) -> InlineTinyThumbnailBackgroundView {
    let view = InlineTinyThumbnailBackgroundView()
    view.translatesAutoresizingMaskIntoConstraints = true
    return view
  }

  func updateUIView(_ view: InlineTinyThumbnailBackgroundView, context: Context) {
    view.setStrippedBytes(bytes)
  }
}
#else
private struct Representable: NSViewRepresentable {
  let bytes: Data

  func makeNSView(context: Context) -> InlineTinyThumbnailBackgroundView {
    let view = InlineTinyThumbnailBackgroundView()
    view.translatesAutoresizingMaskIntoConstraints = true
    return view
  }

  func updateNSView(_ view: InlineTinyThumbnailBackgroundView, context: Context) {
    view.setStrippedBytes(bytes)
  }
}
#endif
