package chat.inline.android

import chat.inline.protocol.Chat
import chat.inline.protocol.Space
import chat.inline.protocol.User
import chat.inline.ui.Face

/** The photo of a space. */
data class SpacePhoto(val id: String, val url: String)

fun User.face(): Face = Face.person(first_name, last_name, username, email, profile_photo?.takeIf { it.cdn_url != null || it.stripped_thumb != null }?.let { Owned(it, Whose.Person(id)) })
fun Space.face(): Face = Face.space(name, photo_url?.let { SpacePhoto(photo_file_unique_id ?: it, it) })
fun Chat.face(): Face = Face.thread(emoji, title)
/** While it isn't known who it is. */
val Unknown = Face(Face.Kind.Person, "", "")
