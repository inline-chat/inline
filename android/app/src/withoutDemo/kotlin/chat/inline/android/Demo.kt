package chat.inline.android

/** Release builds have no made-up account. */
val demo: (suspend (Core) -> Unit)? get() = null
