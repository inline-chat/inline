import InlineShare
import SwiftUI

/// What is being shared, above the chats: a strip of pictures, or one row for a single file, link
/// or text. Pictures come from the files as they are prepared.
struct SharePreview: View {
  let model: ShareModel

  static let tileSize: CGFloat = 56

  var body: some View {
    if model.files.count > 1 {
      ScrollView(.horizontal) {
        LazyHStack(spacing: 6) {
          ForEach(model.files) { ShareFileTile(file: $0) }
        }
        .padding(.horizontal, 16)
      }
      .scrollIndicators(.hidden)
      .frame(height: Self.tileSize)
    } else {
      HStack(spacing: 12) {
        if let file = model.files.first {
          ShareFileTile(file: file)
          ShareSummary(title: file.name, detail: file.detail, isProblem: file.problem != nil)
        } else {
          ShareTile { Image(systemName: symbol).font(.system(size: 20)).foregroundStyle(.secondary) }
          ShareSummary(title: title, detail: detail)
        }
      }
      .padding(.horizontal, 16)
      .frame(maxWidth: .infinity, minHeight: Self.tileSize, alignment: .leading)
      .accessibilityElement(children: .combine)
    }
  }

  // Nothing is known until the sharing app answers, so the row keeps its place without words.
  private var symbol: String {
    guard let content = model.content else { return "square.and.arrow.up" }
    return content.links.isEmpty ? "text.alignleft" : "link"
  }

  private var title: String {
    guard let content = model.content else { return " " }
    return content.texts.first ?? content.links.first.map(Self.shortened) ?? " "
  }

  private var detail: String? {
    guard let content = model.content, !content.texts.isEmpty else { return nil }
    return content.links.first.map(Self.shortened)
  }

  private static func shortened(_ link: URL) -> String {
    guard let host = link.host() else { return link.absoluteString }
    let path = link.path()
    return path == "/" ? host : host + path
  }
}

private struct ShareSummary: View {
  let title: String
  var detail: String?
  var isProblem = false

  var body: some View {
    VStack(alignment: .leading, spacing: 2) {
      Text(title)
        .font(.subheadline.weight(.medium))
        .foregroundStyle(.primary)
        .lineLimit(detail == nil ? 2 : 1)
        .truncationMode(.middle)
      if let detail {
        Text(detail)
          .font(.caption)
          .foregroundStyle(isProblem ? Color.orange : Color.secondary)
          .lineLimit(isProblem ? 3 : 1)
      }
    }
  }
}

private struct ShareFileTile: View {
  let file: ShareModel.FilePreview

  var body: some View {
    ShareTile {
      if let thumbnail = file.thumbnail {
        Image(decorative: thumbnail, scale: 1)
          .resizable()
          .scaledToFill()
          .transition(.opacity)
      } else {
        Image(systemName: symbol)
          .font(.system(size: 20))
          .foregroundStyle(.secondary)
      }
    }
    .overlay(alignment: .bottomTrailing) {
      if file.problem != nil {
        Image(systemName: "exclamationmark.triangle.fill")
          .font(.system(size: 12))
          .foregroundStyle(.orange)
          .padding(4)
          .background(.background, in: .circle)
          .padding(3)
      } else if let duration = file.duration {
        Text(Duration.seconds(duration).formatted(.time(pattern: .minuteSecond)))
          .font(.system(size: 10, weight: .semibold).monospacedDigit())
          .foregroundStyle(.white)
          .padding(.horizontal, 4)
          .padding(.vertical, 1)
          .background(.black.opacity(0.5), in: .capsule)
          .padding(3)
      }
    }
    .animation(.easeOut(duration: 0.15), value: file.thumbnail != nil)
    .accessibilityElement()
    .accessibilityLabel(file.name)
    .accessibilityValue(file.problem ?? "")
  }

  private var symbol: String {
    switch file.kind {
    case .photo: "photo"
    case .video: "video"
    case .document: "doc"
    }
  }
}

private struct ShareTile<Content: View>: View {
  @ViewBuilder let content: Content

  var body: some View {
    Color(uiColor: .secondarySystemFill)
      .overlay { content }
      .frame(width: SharePreview.tileSize, height: SharePreview.tileSize)
      .clipShape(.rect(cornerRadius: 10))
  }
}

private extension ShareModel.FilePreview {
  var detail: String? {
    problem ?? byteCount.map { $0.formatted(.byteCount(style: .file)) }
  }
}
