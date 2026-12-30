package chat.inline.fixtures

import chat.inline.core.data.with
import chat.inline.protocol.Message
import chat.inline.protocol.MessageAck

/** As it is kept on the phone, seen to by these, one after the other. */
fun acked(message: Message, vararg who: Long): Message = message.with(who.mapIndexed { i, one -> MessageAck(message.id, one, i + 1L) })
