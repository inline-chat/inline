import InlineProtocol

public extension InlineProtocol.Photo.Format {
  func toExtension() -> String {
    switch self {
      case .jpeg: ".jpeg"
      case .png: ".png"
      default: ".jpeg"
    }
  }

  func toMimeType() -> String {
    switch self {
      case .jpeg: "image/jpeg"
      case .png: "image/png"
      default: "image/jpeg"
    }
  }
  
  func toImageFormat() -> ImageFormat {
    switch self {
      case .jpeg: .jpeg
      case .png: .png
      default: .jpeg
    }
  }
}

public extension InputMedia {
  /// From photo server ID received from the server after upload
  static func fromPhotoId(_ photoId: Int64) -> InputMedia {
    InputMedia.with {
      $0.media = .photo(.with {
        $0.photoID = photoId
      })
    }
  }
  
  static func fromVideoId(_ videoId: Int64) -> InputMedia {
    InputMedia.with {
      $0.media = .video(.with {
        $0.videoID = videoId
      })
    }
  }
  
  static func fromDocumentId(_ documentId: Int64) -> InputMedia {
    InputMedia.with {
      $0.media = .document(.with {
        $0.documentID = documentId
      })
    }
  }

  static func fromVoiceId(_ voiceId: Int64) -> InputMedia {
    InputMedia.with {
      $0.media = .voice(.with {
        $0.voiceID = voiceId
      })
    }
  }

  static func fromStickerId(_ stickerId: Int64) -> InputMedia {
    InputMedia.with {
      $0.media = .sticker(.with {
        $0.stickerID = stickerId
      })
    }
  }

  static func fromGifId(_ gifId: Int64) -> InputMedia {
    InputMedia.with {
      $0.media = .gif(.with {
        $0.gifID = gifId
      })
    }
  }

  static func fromRemoteVideo(_ video: InlineProtocol.RemoteVideo) -> InputMedia {
    InputMedia.with {
      $0.media = .remoteVideo(video.input)
    }
  }

  static func fromNudge() -> InputMedia {
    InputMedia.with {
      $0.media = .nudge(.init())
    }
  }
}

public extension InlineProtocol.RemoteVideo {
  /// What the server is told of it. It works out the site and the page itself.
  var input: InputMediaRemoteVideo {
    .with {
      $0.url = url
      $0.w = w
      $0.h = h
      $0.isAnimated = isAnimated
      if hasDuration { $0.duration = duration }
      if hasStillURL { $0.stillURL = stillURL }
      if hasTitle { $0.title = title }
      if hasProviderID { $0.providerID = providerID }
    }
  }

  /// The link that stands for it wherever it can't be shown, such as in apps from before remote videos.
  var link: String { hasPageURL ? pageURL : url }
}

public extension InlineProtocol.Message {
  /// What the sender wrote: the text without a remote video's link, which the server puts on its last line for
  /// apps that can't show the video.
  var ownText: String? {
    guard hasMessage else { return nil }
    guard hasRemoteVideo, message.hasSuffix(remoteVideo.link) else { return message }
    var text = message.unicodeScalars.dropLast(remoteVideo.link.unicodeScalars.count)
    if text.last == "\n" { text.removeLast() }
    return text.isEmpty ? nil : String(text)
  }

  /// The entities in `ownText`.
  var ownEntities: MessageEntities? {
    guard hasEntities else { return nil }
    guard hasRemoteVideo else { return entities }
    let end = Int64(ownText?.utf16.count ?? 0)
    let own = entities.entities.filter { $0.offset + $0.length <= end }
    return own.isEmpty ? nil : .with { $0.entities = own }
  }
}
