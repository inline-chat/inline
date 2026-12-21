enum AttachmentPickerLibraryActionTarget {
  case openLibrary
  case manageLimitedAccess
}

private enum AttachmentPickerSelectedMediaLabel {
  case photo
  case video
  case item

  init(selectedItems: [AttachmentPickerModel.RecentItem]) {
    let mediaTypes = Set(selectedItems.map(\.mediaType))
    if mediaTypes.count > 1 {
      self = .item
      return
    }

    switch mediaTypes.first {
    case .video:
      self = .video
    case .image:
      self = .photo
    case .none:
      self = .item
    }
  }

  func text(for count: Int) -> String {
    // One key per noun so each language can phrase the whole button (and its plural forms).
    switch self {
    case .photo:
      String(localized: "Add \(count) photos")
    case .video:
      String(localized: "Add \(count) videos")
    case .item:
      String(localized: "Add \(count) items")
    }
  }
}

func attachmentPickerSendSelectedButtonTitle(for selectedItems: [AttachmentPickerModel.RecentItem]) -> String {
  let count = selectedItems.count
  let label = AttachmentPickerSelectedMediaLabel(selectedItems: selectedItems)
  return label.text(for: count)
}

func resolveAttachmentPickerLibraryActionTarget(
  showsLimitedAccessNotice: Bool
) -> AttachmentPickerLibraryActionTarget {
  if showsLimitedAccessNotice {
    return .manageLimitedAccess
  }

  return .openLibrary
}
