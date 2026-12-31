package chat.inline.android

import android.app.Application
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.RemoteInput
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.LocusId
import android.content.pm.ShortcutInfo
import android.content.pm.ShortcutManager
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.drawable.Icon
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.SystemClock
import android.util.Log
import chat.inline.android.Talks.Ring
import chat.inline.core.News
import chat.inline.core.Push
import chat.inline.core.data.Listed
import chat.inline.protocol.User
import chat.inline.ui.Face
import chat.inline.ui.FacePaint
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch

/**
 * Shows what the person should hear of, whichever way it came, and takes it back once they have seen it. What it shows is
 * kept by Android: after a new start of the app it goes on from there. [people] says who someone is, if the phone knows.
 */
class Bell(private val context: Application, private val scope: CoroutineScope, private val words: StateFlow<Words>, private val photos: Photos, private val people: suspend (Long) -> User?) {
    private val manager = context.getSystemService(NotificationManager::class.java)
    private val talks = Talks(SystemClock::elapsedRealtime)
    private var restored = false
    private val _shown = MutableStateFlow(emptySet<Long>())
    /** The chats that are among the notifications. */
    val shown: StateFlow<Set<Long>> = _shown.asStateFlow()
    /** The phone lets us show anything at all. */
    val allowed get() = manager.areNotificationsEnabled()

    /** [at]: when it was written, in milliseconds. */
    @Synchronized fun heard(push: Push, at: Long) {
        restore()
        when (push) {
            is Push.Said -> { push.before.forEach { heard(it, at) }; val ring = talks.said(push, at) ?: return; push.face?.let { url -> faces.getOrPut(push.from) { Face.person(push.name, null, null, photo = SpacePhoto(url, url)) } }; talks.dropped.forEach { late.remove(it); manager.cancel(tag(it), CHAT) }; talks.dropped.clear(); show(push.chat, ring); know(push.chat, push.from) }
            is Push.Told -> told(push, at)
            is Push.Read -> if (talks.read(push.chat, push.upTo)) show(push.chat, null)
            is Push.Deleted -> if (talks.deleted(push.chat, push.messages)) show(push.chat, null)
        }
    }

    /** The same, from the app's own connection. */
    fun heard(news: News, words: Words) {
        val now = System.currentTimeMillis()
        when (news) {
            is News.Gone -> heard(Push.Deleted(news.chat, news.messages.toList()), now)
            is News.Reacted -> { val who = words.name(news.from); val what = words.preview(news.message); val title = news.chat.named(); heard(Push.Told(news.chat.id, title ?: who, if (title == null) words.with(R.string.reacted, news.emoji, what) else words.with(R.string.who_reacted, who, news.emoji, what), news.silent), now) }
            is News.Said -> {
                val message = news.message; news.from?.let { synchronized(this) { faces[it.id] = it.face() } }
                heard(Push.Said(news.chat.id, message.id, message.from_id, words.name(news.from), null, news.chat.named(), news.chat.chat.emoji?.ifBlank { null }, if (message.grouped_id != null && message.message.isNullOrBlank()) words[R.string.photos] else words.preview(message), news.silent, news.urgent, emptyList()), minOf(now, message.date * 1000))
            }
        }
    }
    /** As the server does it: a thread without a name stands under the name of whoever wrote. */
    private fun Listed.named() = if (person != null || chat.untitled == true) null else chat.title.trim().ifEmpty { null }

    /** The person looks at this chat, so nothing has to be said of it. */
    @Synchronized fun looking(chat: Long) { restore(); talks.looking = chat; forget(chat) }
    /** They have read it [upTo] a message, whose push can still be on its way. */
    @Synchronized fun left(chat: Long, upTo: Long) { if (talks.looking == chat) talks.looking = null; if (upTo > 0) talks.read(chat, upTo) }
    @Synchronized fun forget(chat: Long) { talks.forget(chat); late.remove(chat); active()?.forEach { if (it.tag == tag(chat) || it.tag == toldTag(chat)) manager.cancel(it.tag, it.id) }; around() }
    /** Up to where chats were read, here or on another device. */
    @Synchronized fun read(upTo: Map<Long, Long>) { restore(); for ((chat, message) in upTo) if (talks.read(chat, message)) show(chat, null) }
    /** The person answered in the notification. It stays, with the answer in it. */
    @Synchronized fun answered(chat: Long, text: String) { restore(); talks.answered(chat, text, System.currentTimeMillis()); show(chat, null) }
    /** What they wrote there can't be kept, so it won't be sent. */
    @Synchronized fun lost(chat: Long) = put(toldTag(chat), LOST, Notification.Builder(context, channel(LOUD)).plain(words.value[R.string.failed_to_send], words.value[R.string.failed_to_send_under], chat).build())

    /** Everything of the account that is leaving. */
    @Synchronized fun clear() {
        talks.clear(); late.clear(); faces.clear(); known.clear(); published.clear(); _shown.value = emptySet()
        try { active()?.forEach { if (it.id != Standby.ID) manager.cancel(it.tag, it.id) }; shortcuts?.let { it.removeAllDynamicShortcuts(); it.removeLongLivedShortcuts(it.getShortcuts(ShortcutManager.FLAG_MATCH_CACHED or ShortcutManager.FLAG_MATCH_DYNAMIC).map { one -> one.id }) } } catch (trouble: RuntimeException) { note(trouble) }
    }

    // ---- what is on screen ----

    private fun active() = try { manager.activeNotifications.toList() } catch (trouble: RuntimeException) { note(trouble); null }

    /** Goes on with what Android has, and forgets what was wiped away since. */
    private fun restore() {
        val there = active() ?: return
        if (!restored) { restored = true; for (one in there) if (one.id == CHAT) old(one.notification)?.let(talks::restore) }
        talks.keepOnly(there.mapNotNullTo(HashSet()) { one -> chatOf(one.tag) } + late.keys)
    }

    /** What a notification of ours says. */
    private fun old(it: Notification): Talks.Talk? {
        val about = it.extras.getBundle(OURS) ?: return null; val talk = Talks.Talk(about.getLong("chat"))
        talk.title = about.getString("title"); talk.emoji = about.getString("emoji"); talk.urgent = about.getBoolean("urgent"); talk.loud = about.getBoolean("loud"); talk.answered = about.getLong("answered"); talk.newest = about.getLong("newest")
        @Suppress("DEPRECATION") val all = Notification.MessagingStyle.Message.getMessagesFromBundleArray(it.extras.getParcelableArray(Notification.EXTRA_MESSAGES))
        all.mapTo(talk.words) { word -> Talks.Word(word.extras.getLong("id"), word.extras.getLong("from"), word.senderPerson?.name?.toString().orEmpty(), word.text?.toString().orEmpty(), word.timestamp) }
        return talk.takeIf { it.chat != 0L && it.words.isNotEmpty() }
    }

    /** Android drops what comes faster than a few times a second, so what doesn't fit waits a little, and then shows how it is by then. */
    private var next = 0L; private val late = HashMap<Long, Ring?>()
    private fun show(chat: Long, ring: Ring?) {
        if (chat in late) { late[chat] = listOfNotNull(late[chat], ring).minOrNull(); return }
        val now = SystemClock.elapsedRealtime(); if (now >= next) { next = now + PACE; return post(chat, ring) }
        val wait = next - now; next += PACE; late[chat] = ring
        scope.launch { delay(wait); synchronized(this@Bell) { if (chat in late) post(chat, late.remove(chat)) } }
    }

    private fun post(chat: Long, ring: Ring?) {
        val talk = talks[chat]
        if (talk == null) manager.cancel(tag(chat), CHAT) else { talks.put(talk); put(tag(chat), CHAT, draw(talk, ring)) }
        around()
    }

    private fun put(tag: String, id: Int, what: Notification) { try { manager.notify(tag, id, what) } catch (trouble: RuntimeException) { note(trouble) } }
    // Its words can be those of a message.
    private fun note(trouble: RuntimeException) { Log.w("Inline", "notifications: ${trouble.javaClass.simpleName}") }

    /** The one that holds them together. It never rings itself. */
    private fun around() {
        val all = talks.all.map { it.chat }.toSet(); _shown.value = all
        if (all.isEmpty()) return manager.cancel(tag(0), AROUND)
        val words = words.value; val lines = Notification.InboxStyle(); talks.all.reversed().take(6).forEach { talk -> talk.words.lastOrNull { it.message > 0 }?.let { lines.addLine("${talk.title ?: it.name}: ${it.text}") } }
        put(tag(0), AROUND, Notification.Builder(context, channel(LOUD)).setSmallIcon(R.drawable.notification).setColor(COLOR).setStyle(lines).setContentTitle(words[R.string.app_name]).setContentText(words.count(R.plurals.chats_with_news, all.size))
            .setGroup(GROUP).setGroupSummary(true).setGroupAlertBehavior(Notification.GROUP_ALERT_CHILDREN).setAutoCancel(true).setContentIntent(opening(0)).setVisibility(Notification.VISIBILITY_PRIVATE).setPublicVersion(hidden(talks.all.sumOf { talk -> talk.words.count { it.message > 0 } })).build())
    }

    private fun draw(talk: Talks.Talk, ring: Ring?): Notification {
        val words = words.value; val many = talk.many; val last = talk.words.last(); val title = talk.title ?: if (many) words[R.string.untitled] else talk.words.lastOrNull { it.message > 0 }?.name.orEmpty()
        val style = Notification.MessagingStyle(android.app.Person.Builder().setName(words[R.string.you]).build()).setGroupConversation(many); if (many) style.conversationTitle = title
        val icons = HashMap<Long, Icon>()
        for (word in talk.words) style.addMessage(Notification.MessagingStyle.Message(word.text, word.at, if (word.message == 0L) null else person(word, icons)).apply { extras.putLong("id", word.message); extras.putLong("from", word.from) })
        publish(talk, title, many)
        return Notification.Builder(context, channel(if (talk.urgent) URGENT else if (talk.loud) LOUD else SILENT)).setSmallIcon(R.drawable.notification).setColor(COLOR).setStyle(style)
            .setCategory(Notification.CATEGORY_MESSAGE).setWhen(last.at).setShowWhen(true).setNumber(talk.words.count { it.message > 0 }).setAutoCancel(true).setGroup(GROUP).setGroupAlertBehavior(Notification.GROUP_ALERT_CHILDREN)
            // Whoever just heard one of a chat doesn't have to hear the next one a second later.
            .setOnlyAlertOnce(ring == null || ring == Ring.Quietly)
            .setContentIntent(opening(talk.chat)).setShortcutId(shortcut(talk.chat)).setLocusId(LocusId(shortcut(talk.chat)))
            // On a locked phone only that there is something, if the person wants it so.
            .setVisibility(Notification.VISIBILITY_PRIVATE).setPublicVersion(hidden(talk.words.count { it.message > 0 }))
            .addAction(Notification.Action.Builder(null, words[R.string.reply], doing(Answers.REPLY, talk, open = true)).addRemoteInput(RemoteInput.Builder(Answers.TEXT).setLabel(words[R.string.message]).build()).setAllowGeneratedReplies(true).setSemanticAction(Notification.Action.SEMANTIC_ACTION_REPLY).build())
            .addAction(Notification.Action.Builder(null, words[R.string.mark_as_read], doing(Answers.READ, talk, open = false)).setSemanticAction(Notification.Action.SEMANTIC_ACTION_MARK_AS_READ).build())
            .addExtras(Bundle().apply { putBundle(OURS, Bundle().apply { putLong("chat", talk.chat); putString("title", talk.title); putString("emoji", talk.emoji); putBoolean("urgent", talk.urgent); putBoolean("loud", talk.loud); putLong("answered", talk.answered); putLong("newest", talk.newest) }) }).build()
    }

    private fun hidden(count: Int) = Notification.Builder(context, channel(LOUD)).setSmallIcon(R.drawable.notification).setColor(COLOR).setContentTitle(words.value[R.string.app_name]).setContentText(words.value.count(R.plurals.new_messages_count, count)).build()

    /** Something that isn't a message, such as a reaction or an agent that waits. */
    private fun told(it: Push.Told, at: Long) {
        if (it.chat != null && it.chat == talks.looking || it.title.isBlank() && it.text.isBlank()) return
        // The same one can come twice. Another one stands beside it.
        put(toldTag(it.chat ?: 0), TOLD + (it.title.hashCode() * 31 + it.text.hashCode() and 0xFFFFFF), Notification.Builder(context, channel(if (it.silent) SILENT else LOUD)).plain(it.title, it.text, it.chat).setWhen(at).setShowWhen(true).setOnlyAlertOnce(true).build())
    }
    private fun Notification.Builder.plain(title: String, text: String, chat: Long?) = setSmallIcon(R.drawable.notification).setColor(COLOR).setContentTitle(title).setContentText(text).setStyle(Notification.BigTextStyle().bigText(text)).setCategory(Notification.CATEGORY_SOCIAL).setAutoCancel(true).setContentIntent(opening(chat ?: 0)).setVisibility(Notification.VISIBILITY_PRIVATE)

    // ---- who it is ----

    private val faces = HashMap<Long, Face>(); private val known = HashSet<Long>()
    private val size = (52 * context.resources.displayMetrics.density).toInt()
    private fun face(word: Talks.Word) = faces[word.from] ?: Face.person(word.name, null, null)
    private fun person(word: Talks.Word, icons: HashMap<Long, Icon>) = android.app.Person.Builder().setName(word.name.ifBlank { words.value[R.string.nobody] }).setKey("person-${word.from}").setIcon(icons.getOrPut(word.from) { Icon.createWithBitmap(picture(face(word), size)) }).build()

    private fun picture(face: Face, size: Int, whole: Boolean = false): Bitmap = Bitmap.createBitmap(size, size, Bitmap.Config.ARGB_8888).also { bitmap ->
        val canvas = Canvas(bitmap); val paint = FacePaint(false); val photo = face.photo?.let { photos.here(it, this.size) }
        // An icon of the home screen shows two thirds of its picture, in the phone's own shape. Behind the round face lies the same one, large.
        if (whole) { paint.draw(canvas, face.copy(sign = " "), photo, -size * 0.25f, -size * 0.25f, size * 1.5f); paint.draw(canvas, face, photo, size / 6f, size / 6f, size * 2 / 3f) } else paint.draw(canvas, face, photo, 0f, 0f, size.toFloat())
    }

    /** Their photo comes a moment later than their words, once for each. */
    private fun know(chat: Long, person: Long) {
        if (!known.add(person)) return
        scope.launch {
            people(person)?.let { synchronized(this@Bell) { faces[person] = it.face() } }
            val photo = synchronized(this@Bell) { faces[person]?.photo } ?: return@launch
            if (photos.here(photo, size) != null || photos.get(photo, size) != null) synchronized(this@Bell) { if (talks[chat] != null) show(chat, null) }
        }
    }

    // ---- the chat as a place on the phone: its own picture in the notification, and its own settings there ----

    private val shortcuts: ShortcutManager? = context.getSystemService(ShortcutManager::class.java); private val published = HashMap<Long, String>()
    private fun publish(talk: Talks.Talk, title: String, many: Boolean) {
        val word = talk.words.lastOrNull { it.message > 0 } ?: return; val face = if (many) Face.thread(talk.emoji, title) else face(word)
        val now = "$title ${talk.emoji} ${face.photo?.let { photos.here(it, size) != null }}"; if (published[talk.chat] == now) return
        val icon = Icon.createWithAdaptiveBitmap(picture(face, size * 2, whole = true))
        try {
            shortcuts?.pushDynamicShortcut(ShortcutInfo.Builder(context, shortcut(talk.chat)).setShortLabel(title.ifBlank { words.value[R.string.untitled] }).setLongLived(true).setLocusId(LocusId(shortcut(talk.chat))).setIcon(icon).setIntent(Intent(context, MainActivity::class.java).setAction(OPEN).setData(address(talk.chat))).setCategories(setOf("android.shortcut.conversation"))
                .apply { if (!many) setPersons(arrayOf(android.app.Person.Builder().setName(title.ifBlank { words.value[R.string.nobody] }).setKey("person-${word.from}").build())) }.build())
            published[talk.chat] = now
        } catch (trouble: RuntimeException) { note(trouble) }
    }

    // ---- what is tapped ----

    private fun opening(chat: Long): PendingIntent = PendingIntent.getActivity(context, 0, Intent(context, MainActivity::class.java).setAction(OPEN).setData(address(chat)).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK), PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
    /** [open]: Android puts what was written into it. */
    private fun doing(what: String, talk: Talks.Talk, open: Boolean): PendingIntent = PendingIntent.getBroadcast(context, 0, Intent(context, Answers::class.java).setAction(what).setData(address(talk.chat)).putExtra(Answers.UP_TO, talk.newest),
        PendingIntent.FLAG_UPDATE_CURRENT or if (!open) PendingIntent.FLAG_IMMUTABLE else if (Build.VERSION.SDK_INT >= 31) PendingIntent.FLAG_MUTABLE else 0)

    // ---- the kinds that the phone's settings show ----

    private var named: Words? = null
    private fun channel(id: String): String {
        val words = words.value; if (named === words) return id
        named = words
        manager.createNotificationChannels(listOf(
            NotificationChannel(LOUD, words[R.string.messages], NotificationManager.IMPORTANCE_HIGH), NotificationChannel(SILENT, words[R.string.silent_messages], NotificationManager.IMPORTANCE_LOW),
            NotificationChannel(URGENT, words[R.string.urgent_messages], NotificationManager.IMPORTANCE_HIGH).apply { vibrationPattern = longArrayOf(0, 400, 150, 400, 150, 400) },
            NotificationChannel(STANDING, words[R.string.standby], NotificationManager.IMPORTANCE_MIN).apply { setShowBadge(false) },
        ))
        return id
    }
    /** So that they are in the phone's settings before anything was shown. */
    @Synchronized fun prepare() { channel(LOUD) }
    /** What Android wants to see while the app stays connected. */
    @Synchronized fun standing(): Notification = Notification.Builder(context, channel(STANDING)).setSmallIcon(R.drawable.notification).setContentTitle(words.value[R.string.standby_on]).setCategory(Notification.CATEGORY_SERVICE).setShowWhen(false).setOngoing(true)
        .setContentIntent(PendingIntent.getActivity(context, 0, Intent(context, MainActivity::class.java).setAction(SET).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK), PendingIntent.FLAG_IMMUTABLE)).build()

    companion object {
        /** Opens the chat that the address names, or only the app. */
        const val OPEN = "chat.inline.OPEN"
        /** Opens the settings of notifications. */
        const val SET = "chat.inline.NOTIFICATIONS"
        private const val LOUD = "messages"; private const val SILENT = "silent"; private const val URGENT = "urgent"; private const val STANDING = "standby"
        private const val GROUP = "chats"; private const val OURS = "chat.inline"; private const val CHAT = 1; private const val AROUND = 2; private const val LOST = 3; private const val TOLD = 0x1000000
        private const val PACE = 220L; private val COLOR = 0xFF0088FF.toInt()
        private fun tag(chat: Long) = "chat:$chat"; private fun toldTag(chat: Long) = "about:$chat"; private fun shortcut(chat: Long) = "chat-$chat"
        private fun chatOf(tag: String?) = tag?.takeIf { it.startsWith("chat:") }?.removePrefix("chat:")?.toLongOrNull()?.takeIf { it != 0L }
        /** Two that differ only in what goes with them would count as one and the same. */
        private fun address(chat: Long): Uri = Uri.fromParts("inline-chat", "$chat", null)
        fun chat(address: Uri?): Long? = address?.takeIf { it.scheme == "inline-chat" }?.schemeSpecificPart?.toLongOrNull()?.takeIf { it != 0L }
    }
}

/** What someone does in a notification. Only the notification itself can start it. */
class Answers : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        val chat = Bell.chat(intent.data) ?: return; val text = if (intent.action == REPLY) RemoteInput.getResultsFromIntent(intent)?.getCharSequence(TEXT)?.toString()?.trim()?.ifEmpty { null } ?: return else null
        val end = goAsync(); (context.applicationContext as InlineApp).core.answer(chat, intent.getLongExtra(UP_TO, 0), text) { end.finish() }
    }
    companion object { const val REPLY = "chat.inline.REPLY"; const val READ = "chat.inline.READ"; const val TEXT = "text"; const val UP_TO = "upTo" }
}
