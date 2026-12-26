package chat.inline.android

import chat.inline.fixtures.madeUpAccount

/** Opens an account with made-up chats, from a server inside the app. */
val demo: (suspend (Core) -> Unit)? get() = { core -> core.openDemo(::madeUpAccount) }
