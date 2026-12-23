import InlineKit
import InlineSharedSnapshot
import InlineUI
import SwiftUI

struct ShareDestinationRow: View, Equatable {
  let chat: SharedChat
  let title: String
  let user: SharedUser?
  let isSelected: Bool

  private static let avatarSize: CGFloat = 28
  /// The smallest height that is still easy to tap. Larger text makes the row taller.
  private static let minimumRowHeight: CGFloat = 44

  nonisolated static func == (lhs: ShareDestinationRow, rhs: ShareDestinationRow) -> Bool {
    lhs.chat.id == rhs.chat.id
      && lhs.title == rhs.title
      && lhs.chat.emoji == rhs.chat.emoji
      && lhs.chat.isReplyThread == rhs.chat.isReplyThread
      && lhs.user == rhs.user
      && lhs.isSelected == rhs.isSelected
  }

  var body: some View {
    HStack(spacing: 10) {
      ShareAvatarView(chat: chat, title: title, user: user, size: Self.avatarSize)

      Text(title)
        .font(.body)
        .foregroundStyle(.primary)
        .lineLimit(1)
        .frame(maxWidth: .infinity, alignment: .leading)

      ShareSelectionIndicator(isSelected: isSelected)
        .accessibilityHidden(true)
    }
    .padding(.vertical, 6)
    .frame(minHeight: Self.minimumRowHeight)
    .contentShape(Rectangle())
    .accessibilityElement(children: .combine)
    .accessibilityAddTraits(.isButton)
    .accessibilityAddTraits(isSelected ? .isSelected : [])
  }
}

private struct ShareSelectionIndicator: View, Equatable {
  let isSelected: Bool

  var body: some View {
    ZStack {
      Circle()
        .strokeBorder(Color.secondary.opacity(isSelected ? 0 : 0.3), lineWidth: 1.2)

      Circle()
        .fill(Color.accentColor)
        .scaleEffect(isSelected ? 1 : 0.72)
        .opacity(isSelected ? 1 : 0)

      Image(systemName: "checkmark")
        .font(.system(size: 10, weight: .bold))
        .foregroundStyle(.white)
        .scaleEffect(isSelected ? 1 : 0.55)
        .opacity(isSelected ? 1 : 0)
    }
    .frame(width: 20, height: 20)
    .animation(.snappy(duration: 0.14, extraBounce: 0), value: isSelected)
  }
}

struct ShareAvatarView: View, Equatable {
  let chat: SharedChat
  let title: String
  let user: SharedUser?
  let size: CGFloat

  nonisolated static func == (lhs: ShareAvatarView, rhs: ShareAvatarView) -> Bool {
    lhs.chat.id == rhs.chat.id
      && lhs.title == rhs.title
      && lhs.chat.emoji == rhs.chat.emoji
      && lhs.chat.isReplyThread == rhs.chat.isReplyThread
      && lhs.user == rhs.user
      && lhs.size == rhs.size
  }

  var body: some View {
    Group {
      if let user {
        UserAvatar(
          user: user.inlineUser,
          size: size,
          cacheRemoteAvatar: false,
          localAvatarURL: user.sharedAvatarURL
        )
      } else {
        ThreadIconView(
          ThreadIconDescriptor(
            emoji: chat.emoji,
            title: title,
            isReplyThread: chat.isReplyThread ?? (chat.peerThreadId != nil),
            accessibilityLabel: title
          ),
          size: .compact(size),
          shape: .circle
        )
      }
    }
    .frame(width: size, height: size)
    .fixedSize()
  }
}

private extension SharedUser {
  var inlineUser: User {
    var user = User(
      id: id,
      email: email,
      firstName: firstName.isEmpty ? nil : firstName,
      lastName: lastName.isEmpty ? nil : lastName,
      username: username
    )
    user.profileCdnUrl = profileCdnUrl
    user.profileLocalPath = profileLocalPath
    user.profileFileUniqueId = profileFileUniqueId
    return user
  }
}
