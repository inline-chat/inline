package chat.inline.fixtures

import chat.inline.protocol.AccountSession
import chat.inline.protocol.AgentRunState
import chat.inline.protocol.Block
import chat.inline.protocol.BlockCode
import chat.inline.protocol.BlockContent
import chat.inline.protocol.BlockDiff
import chat.inline.protocol.BlockDisclosure
import chat.inline.protocol.BlockForm
import chat.inline.protocol.BlockFormField
import chat.inline.protocol.BlockFormNumber
import chat.inline.protocol.BlockFormOption
import chat.inline.protocol.BlockFormSelect
import chat.inline.protocol.BlockFormText
import chat.inline.protocol.BlockFormToggle
import chat.inline.protocol.BlockHeading
import chat.inline.protocol.BlockList
import chat.inline.protocol.BlockListItem
import chat.inline.protocol.BlockStatus
import chat.inline.protocol.BlockStep
import chat.inline.protocol.BlockSteps
import chat.inline.protocol.BlockTable
import chat.inline.protocol.BlockTableRow
import chat.inline.protocol.BlockText
import chat.inline.protocol.BotChatSettingsButton
import chat.inline.protocol.BotChatSettingsDocument
import chat.inline.protocol.BotChatSettingsFolder
import chat.inline.protocol.BotChatSettingsFolderOption
import chat.inline.protocol.BotChatSettingsInfo
import chat.inline.protocol.BotChatSettingsItem
import chat.inline.protocol.BotChatSettingsSection
import chat.inline.protocol.BotChatSettingsSelect
import chat.inline.protocol.BotChatSettingsSelectOption
import chat.inline.protocol.BotChatSettingsToggle
import chat.inline.protocol.BotCommand
import chat.inline.protocol.Dialog
import chat.inline.protocol.DialogNotificationSettings
import chat.inline.protocol.Document
import chat.inline.protocol.LastOnline
import chat.inline.protocol.Message
import chat.inline.protocol.MessageAction
import chat.inline.protocol.MessageActionCallback
import chat.inline.protocol.MessageActionConfirm
import chat.inline.protocol.MessageActionResponseUi
import chat.inline.protocol.MessageActionRow
import chat.inline.protocol.MessageActionToast
import chat.inline.protocol.MessageActions
import chat.inline.protocol.MessageAttachment
import chat.inline.protocol.MessageAttachments
import chat.inline.protocol.MessageDocument
import chat.inline.protocol.MessageEntities
import chat.inline.protocol.MessageEntity
import chat.inline.protocol.MessageMedia
import chat.inline.protocol.MessagePhoto
import chat.inline.protocol.MessageReactions
import chat.inline.protocol.MessageReplies
import chat.inline.protocol.MessageVoice
import chat.inline.protocol.Photo
import chat.inline.protocol.PhotoSize
import chat.inline.protocol.Reaction
import chat.inline.protocol.UrlPreview
import chat.inline.protocol.User
import chat.inline.protocol.UserStatus
import chat.inline.protocol.Voice
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import kotlin.random.Random

/** Text and the blocks over it, written one after the other. */
class Written {
    private val text = StringBuilder(); private val blocks = ArrayList<Block>()
    private fun range(part: String): BlockText { if (text.isNotEmpty()) text.append('\n'); return BlockText(text.length.toLong(), part.length.toLong()).also { text.append(part) } }
    fun title(part: String) = apply { blocks += Block(heading = BlockHeading(range(part), 2)) }
    fun text(part: String) = apply { blocks += Block(paragraph = range(part)) }
    fun code(part: String) = apply { blocks += Block(code = BlockCode(range(part), "kotlin")) }
    fun list(vararg parts: String) = apply { blocks += Block(list = BlockList(BlockList.Kind.KIND_ORDERED, 1, parts.map { BlockListItem(listOf(Block(paragraph = range(it)))) })) }
    fun part(name: String, open: Boolean = false, inside: Written.() -> Unit) = apply { val summary = range(name); val before = blocks.size; inside(); val mine = blocks.subList(before, blocks.size); val children = mine.toList(); mine.clear(); blocks += Block(disclosure = BlockDisclosure(summary = summary, children = children, initially_open = open)) }
    fun change(path: String, part: String, more: Int, less: Int) = apply { blocks += Block(diff = BlockDiff(path = range(path), text = range(part), additions = more, deletions = less)) }
    fun table(vararg rows: List<String>) = apply { blocks += Block(table = BlockTable(rows = rows.map { row -> BlockTableRow(row.map(::range)) }, alignments = rows[0].indices.map { if (it == 0) BlockTable.Alignment.ALIGNMENT_LEFT else BlockTable.Alignment.ALIGNMENT_RIGHT })) }
    fun steps(vararg steps: Pair<String, BlockStatus>) = apply { blocks += Block(steps = BlockSteps(steps.map { (words, status) -> BlockStep(text = range(words), status = status) })) }
    /** Questions to be answered all at once. [inside] adds them, with the words that are theirs. */
    fun form(id: String, name: String, submit: String? = null, closed: Boolean = false, inside: MutableList<BlockFormField>.((String) -> BlockText) -> Unit) = apply { val title = range(name); val fields = ArrayList<BlockFormField>(); fields.inside(::range); blocks += Block(form = BlockForm(form_id = id, title = title, fields = fields, submit_label = submit, closed = closed)) }
    fun whole() = text.toString() to BlockContent(blocks.toList())
}

/** Where the pictures of the made-up account are: nowhere. The demo app draws them itself. */
const val MADE_UP_PICTURES = "made-up.invalid"

private fun picture(seed: Int, wide: Int, high: Int) = MessageMedia(photo = MessagePhoto(Photo(id = seed.toLong(), sizes = listOf(1, 4).map { by -> PhotoSize(type = if (by == 1) "f" else "c", w = wide / by, h = high / by, cdn_url = "https://$MADE_UP_PICTURES/$seed/${wide / by}x${high / by}.jpg") })))
private fun marks(text: String, vararg of: Pair<String, MessageEntity.Type>) = MessageEntities(of.map { (part, type) -> MessageEntity(type = type, offset = text.indexOf(part).toLong(), length = part.length.toLong()) })

/** Waves that swell and fade, as a voice does. */
private val waves = okio.ByteString.of(*ByteArray(96) { i -> (120 + 110 * kotlin.math.sin(i * 0.9) * kotlin.math.sin(i * 0.13)).toInt().coerceIn(0, 255).toByte() })
/** What the pretend server keeps of the made-up account's files, for whoever plays its other end on the web. */
@Volatile var madeUpServer: PretendServer? = null; private set

/** An account for trying the app without signing in: threads and people as at work, a very long chat, and an agent whose answers grow. Everyone is made up. */
fun madeUpAccount(): PretendServer {
    val now = System.currentTimeMillis() / 1000; val dice = Random(7)
    val server = PretendServer(User(id = 1, first_name = "Robin", last_name = "Vale", username = "robin", email = "robin@example.com"))
    fun one(id: Long, first: String, last: String, name: String, minutesAgo: Long? = null) = User(id = id, first_name = first, last_name = last, username = name, status = UserStatus(if (minutesAgo == 0L) UserStatus.Status.ONLINE else UserStatus.Status.OFFLINE, minutesAgo?.let { LastOnline(now - it * 60) }))
    val sara = one(2, "Sara", "Lind", "sara", 0); val daniel = one(3, "Daniel", "Osei", "daniel", 12); val niloofar = one(4, "Niloofar", "Azad", "niloofar", 0); val kenji = one(5, "Kenji", "Ito", "kenji", 200)
    val agent = User(id = 6, first_name = "Agent", username = "agent", bot = true); val mia = one(7, "Mia", "Torres", "", 1_500).copy(username = null); val omar = one(8, "Omar", "Haddad", "omar", 9_000); val lena = one(9, "Lena", "Fischer", "lena", 45)
    listOf(sara, daniel, niloofar, kenji, agent, mia, omar, lena).forEach(server::person)
    server.space(1, "Northwind"); server.space(2, "Side projects")

    fun thread(id: Long, sign: String, title: String, space: Long? = 1, vararg with: Long) { server.chat(id, title, space = space); server.set(id, info = { it.copy(emoji = sign) }); server.members[id] = setOf(1L) + with.toSet() }
    fun say(chat: Long, from: Long, text: String, minutesAgo: Long, change: (Message) -> Message = { it }) = server.post(chat, from, text, date = now - minutesAgo * 60).id.also { server.change(chat, it, change) }
    /** Read up to the last [new] ones. */
    fun read(chat: Long, new: Int = 0, dialog: (Dialog) -> Dialog = { it }) = server.set(chat, dialog = { dialog(it.copy(read_max_id = server.messages(chat).map { m -> m.first }.dropLast(new).lastOrNull() ?: 0)) })
    fun liked(vararg by: Pair<Long, String>): (Message) -> Message = { it.copy(reactions = MessageReactions(by.map { (who, sign) -> Reaction(emoji = sign, user_id = who, message_id = it.id, chat_id = it.chat_id, date = it.date) })) }
    val day = 24 * 60L

    // ---- today ----

    thread(10, "\uD83D\uDE80", "Launch", 1, 2, 3, 4, 5, 6)
    val short = listOf(
        "Morning! Did the build go out last night?", "Yes, green on both. I'm watching crash reports now.", "به نظرم خیلی بهتر شده، فقط فاصله‌ی بالا کمی زیاد است", "了解です。こちらでも確認します 🙂",
        "Agreed, I'll take 8 off the top.", "Nice catch!", "Can someone look at the numbers before lunch?", "On it.",
        "Opening a chat no longer measures rows on the main thread, so the first frame is there at once, also on the slow phone from the drawer.",
    )
    val long = Written().title("What changed since yesterday").text("Found it. The list is measured again because the width changes by one pixel after the keyboard closes.")
        .code("fun widthFor(insets: Insets): Int {\n    val w = root.width - insets.left\n    return w - w % 2\n}").list("I rounded the width.", "I added a test.", "Opening is back to one pass.").whole()
    val people = listOf(1L, 2, 3, 4, 5)
    server.history(10, List(3_000) { if (dice.nextInt(12) == 0) Triple(6L, long.first, long.second) else Triple(people.random(dice), short.random(dice), null) }, now - 3_000 * 200, 200)
    read(10) { it.copy(pinned = true, pinned_order = "a1") }

    server.chat(12, "Agent", with = agent); server.history(12, listOf(Triple(6L, "Ask me something and I'll answer at length.", null)), now - 7_200, 1)
    val work = Written().part("Worked for 48s") { part("Read 3 files") { text("Drawing.kt, Row.kt, MessageList.kt") }; part("Ran the tests", open = true) { code("bun run android test\n205 tests, all passed") } }.text("The width was rounded twice. Now it's once, and opening a chat is one pass again.")
        .change("timeline/Drawing.kt", "@@ -41,3 +41,2 @@\n fun widthFor(insets: Insets): Int {\n-    val w = root.width - insets.left\n-    return w - w % 2\n+    return root.width - insets.left", 1, 2).table(listOf("Chat", "Before", "After"), listOf("Launch", "38 ms", "9 ms"), listOf("Design review", "21 ms", "8 ms")).steps("Find where it's measured twice" to BlockStatus.BLOCK_STATUS_DONE, "Measure it again on a slow phone" to BlockStatus.BLOCK_STATUS_RUNNING, "Write it down" to BlockStatus.BLOCK_STATUS_PENDING).whole()
    say(12, 6, work.first, 40) { it.copy(block_content = work.second) }
    fun button(id: String, text: String, look: MessageAction.Style = MessageAction.Style.STYLE_DEFAULT, confirm: MessageActionConfirm? = null) = MessageAction(action_id = id, text = text, callback = MessageActionCallback(), style = look, confirm = confirm)
    say(12, 6, "Shall I put it on main?", 39) { it.copy(actions = MessageActions(listOf(MessageActionRow(listOf(button("yes", "Yes, go ahead", MessageAction.Style.STYLE_PRIMARY), button("no", "Not yet"))), MessageActionRow(listOf(button("drop", "Throw it away", MessageAction.Style.STYLE_DESTRUCTIVE, MessageActionConfirm("Throw it away?", "The change is gone for good."))))))) }
    val ask = Written().text("Two things before I start.").form("start", "How shall I do it?", "Start") { words ->
        fun option(id: String, name: String, under: String? = null, sketch: String? = null, best: Boolean = false) = BlockFormOption(option_id = id, label = words(name), description = under?.let(words), preview = sketch?.let(words), recommended = best)
        add(BlockFormField(field_id = "where", header_ = words("Where"), label = words("Where does the height come from?"), description = words("Both work with the messages people have now."), required = true, select = BlockFormSelect(listOf(option("server", "From the server", "It's sent with every message", "message Row {\n  int32 height = 1;\n}", best = true), option("phone", "From the phone", "Measured once and kept", "heights[key] = row.height")), allow_other = true)))
        add(BlockFormField(field_id = "try", label = words("Where shall I try it?"), select = BlockFormSelect(listOf(option("old", "The slow phone"), option("new", "A new phone"), option("wide", "A tablet")), multiple = true, default_option_ids = listOf("old"))))
        add(BlockFormField(field_id = "name", label = words("What shall the branch be called?"), required = true, text = BlockFormText(placeholder = "launch/heights", max_length = 40)))
        add(BlockFormField(field_id = "rounds", label = words("How many rounds?"), number = BlockFormNumber(default_value = 3.0, min = 1.0, max = 10.0, integer = true)))
        add(BlockFormField(field_id = "draft", label = words("Open it as a draft"), toggle = BlockFormToggle(true)))
    }.whole()
    say(12, 6, ask.first, 38) { it.copy(block_content = ask.second) }
    server.onPress = { _, action -> MessageActionResponseUi(toast = MessageActionToast(when (action) { "yes" -> "It's on main"; "start" -> "Started. I'll write here when it's done."; else -> "All right" })) }; server.onStop = { server.works(12, 6, AgentRunState.AGENT_RUN_STATE_IDLE) }
    read(12) { it.copy(pinned = true, pinned_order = "a2") }
    fun option(id: String, name: String, under: String? = null, off: Boolean = false) = BotChatSettingsSelectOption(id, name, under, off)
    server.settings[12] = BotChatSettingsDocument(1, "1", listOf(
        BotChatSettingsSection("model", "Model", items = listOf(
            BotChatSettingsItem("model", "Model", select = BotChatSettingsSelect("large", listOf(option("large", "Large", "Thinks longest"), option("medium", "Medium", "For most things"), option("small", "Small", "Answers at once"), option("next", "Next", "Not for this account yet", off = true)))),
            BotChatSettingsItem("effort", "Effort", select = BotChatSettingsSelect("high", listOf(option("low", "Low"), option("high", "High")))),
            BotChatSettingsItem("fast", "Fast answers", "Costs more", toggle = BotChatSettingsToggle(false)),
        )),
        BotChatSettingsSection("work", "Work", "What it may do without asking.", listOf(
            BotChatSettingsItem("folder", "Folder", folder = BotChatSettingsFolder("a", listOf(BotChatSettingsFolderOption("a", "northwind", "Projects"), BotChatSettingsFolderOption("b", "website", "Projects")), host_label = "Robin's MacBook")),
            BotChatSettingsItem("edit", "Change files", toggle = BotChatSettingsToggle(true)), BotChatSettingsItem("net", "Use the web", disabled = true, disabled_reason = "Turned off for this space", toggle = BotChatSettingsToggle(false)),
            BotChatSettingsItem("state", info = BotChatSettingsInfo("Signed in as robin@example.com", BotChatSettingsInfo.Tone.SUCCESS)), BotChatSettingsItem("fresh", "Start a new session", button = BotChatSettingsButton()),
        )),
    ))

    server.commands[6] = listOf(BotCommand("model", "Choose the model for this chat", 1, "name"), BotCommand("compact", "Shorten what it remembers of this chat", 2), BotCommand("clear", "Begin anew", 3), BotCommand("review", "Look over a change", 4, "what to look at"))

    server.chat(11, "Sara Lind", with = sara)
    say(11, 2, "I tried the new build on the train. No signal for half the way and nothing got lost 🎉", 190); say(11, 1, "That's the best thing I've heard all week", 186, liked(2L to "❤️"))
    say(11, 2, "", 90) { it.copy(message = null, media = picture(3, 1200, 1600)) }; say(11, 2, "View from the platform, by the way", 90); say(11, 1, "😍", 88); say(11, 2, "Are you coming tonight?", 4); read(11, new = 1); server.means(11, server.messages(11)[1].first, reaction = true)

    thread(20, "\uD83C\uDFA8", "Design review", 1, 2, 4, 7, 9)
    say(20, 4, "Second round for the message list. The bubbles take the color of the screen behind them now, so a long chat goes from light to deep blue.", 260)
    val shot = say(20, 4, "Here's how it looks with the new spacing", 259) { it.copy(media = picture(1, 1600, 1000)) }
    say(20, 9, "Much calmer. I'd keep the avatars at the bottom of a group, my eye goes there first.", 240, liked(4L to "👍", 2L to "👍", 1L to "👍"))
    val asked = say(20, 7, "Do we still want the name above every group? In small threads everyone knows who is who.", 180) { it.copy(replies = MessageReplies(40, reply_count = 3, has_unread = true, recent_replier_user_ids = listOf(9, 4))) }
    server.acked(20, shot, 2, 9); server.acked(20, asked, 1)
    val kept = say(20, 1, "I'd keep it. New people join all the time.", 176) { it.copy(reply_to_msg_id = asked) }; say(20, 2, "+1", 175)
    val agreed = say(20, 7, "👍", 174) { liked(1L to "❤️")(it).copy(reply_to_msg_id = kept) }; say(20, 1, "🎉🎉", 173) { it.copy(reply_to_msg_id = agreed) }; say(20, 1, "😍", 172) { liked(4L to "👍")(it).copy(reply_to_msg_id = shot) }
    say(20, 9, "", 60) { it.copy(message = null, media = MessageMedia(document = MessageDocument(Document(id = 5, file_name = "spacing-notes.pdf", mime_type = "application/pdf", size = 2_400_000, cdn_url = "https://$MADE_UP_PICTURES/spacing-notes.pdf")))) }
    val mentions = "Numbers are in there. @robin can you check the dark one? It's at https://inline.chat/docs"; val meant = say(20, 9, mentions, 58) { it.copy(entities = marks(mentions, "@robin" to MessageEntity.Type.TYPE_MENTION, "https://inline.chat/docs" to MessageEntity.Type.TYPE_URL)) }
    say(20, 4, "And this is the dark one", 22) { it.copy(media = picture(2, 1080, 1350), reply_to_msg_id = shot, reactions = MessageReactions(listOf(9L to "🔥", 2L to "🔥", 7L to "🔥", 1L to "🔥", 2L to "👀").map { (who, sign) -> Reaction(emoji = sign, user_id = who) })) }
    val rocks = listOf(5 to (1600 to 1000), 6 to (1000 to 1400), 7 to (1200 to 1200), 8 to (1600 to 900), 9 to (1000 to 1300)); rocks.forEachIndexed { i, (seed, size) -> say(20, 7, "", 21) { it.copy(message = if (i == 0) "The five we could take for the store" else null, grouped_id = 77, media = picture(seed, size.first, size.second)) } }
    say(20, 7, "", 20) { it.copy(message = null, media = MessageMedia(voice = MessageVoice(Voice(id = 8, duration = 9, size = 90_000, mime_type = "audio/mp4", cdn_url = "https://$MADE_UP_PICTURES/voice.wav", waveform = waves)))) }
    val page = "I wrote it up: https://inline.chat/docs/android"; say(20, 2, page, 19) { it.copy(entities = marks(page, "https://inline.chat/docs/android" to MessageEntity.Type.TYPE_URL), attachments = MessageAttachments(listOf(MessageAttachment(id = 1, url_preview = UrlPreview(url = "https://inline.chat/docs/android", site_name = "Inline", title = "How the message list is drawn", description = "One view for each row, and nothing in it is measured while you scroll.", photo = picture(11, 1200, 800).photo?.photo))))) }
    read(20, new = 10); server.pinMessage(20, shot); server.means(20, meant); server.leads += 1L
    say(20, 2, "Last thing, @robin: do we ship it on Monday?", 18) { it.copy(entities = marks("Last thing, @robin: do we ship it on Monday?", "@robin" to MessageEntity.Type.TYPE_MENTION)) }.let { server.means(20, it) }
    server.chat(40, "Re: Do we still want the name above every group?", space = 1, parent = 20); server.set(40, info = { it.copy(parent_message_id = asked, emoji = "\uD83C\uDFA8") }); server.members[40] = setOf(1, 4, 7, 9)
    say(40, 9, "Yes. It costs one line and answers a question.", 170); say(40, 4, "Only above the first of a group, though", 168); say(40, 9, "That's what the picture shows 👌", 165); read(40, new = 1) { it.copy(open_ = null) }

    thread(23, "\uD83D\uDCB8", "Server costs", 1, 3, 5); say(23, 3, "Down 18% since we moved the pictures", 330); say(23, 5, "The rest is mostly the database. I'll have a look on Monday.", 320); server.messages(23).last().first.let { server.acked(23, it, 1, 3) }; read(23, new = 1) { it.copy(notification_settings = DialogNotificationSettings(DialogNotificationSettings.Mode.MODE_NONE)) }

    // ---- before ----

    server.chat(22, "Kenji Ito", with = kenji); say(22, 5, "The upload fix is out 🚢", day + 40); say(22, 1, "Works here, thanks!", day + 30); read(22)
    thread(24, "\uD83D\uDCA1", "Onboarding ideas", 1, 7, 9, 2); say(24, 7, "What if the first thread already has something in it? An empty app is a hard place to start.", day + 200); read(24)
    server.chat(25, "Mia Torres", with = mia); say(25, 7, "Sent you the invoice", day + 300); read(25)
    thread(26, "\uD83D\uDDD3️", "Weekly plan", 1, 2, 3, 4, 5, 7, 8, 9); say(26, 3, "Three things this week: the release, the release, and the release", 3 * day); read(26)
    thread(27, "\uD83D\uDC1B", "Bug triage", 1, 3, 5); say(27, 1, "Closed the last two", 5 * day); read(27)
    thread(28, "\uD83C\uDFB8", "Band practice", 2, 8); say(28, 8, "Thursday at seven, bring the good cable", 6 * day); read(28)
    server.chat(29, "Omar Haddad", with = omar); say(29, 8, "Happy to help, just say when", 12 * day); read(29)
    thread(30, "\uD83C\uDFD4️", "Offsite", 1, 2, 3, 4, 5, 7, 8, 9); say(30, 4, "The cabin is booked", 34 * day); read(30)
    thread(31, "✍️", "Website copy", 1, 9); say(31, 9, "Shorter. Then shorter again.", 62 * day); read(31)
    server.chat(32, "Lena Fischer", with = lena, open = false); say(32, 9, "See you Monday", 80 * day); read(32) { it.copy(open_ = null) }
    thread(33, "\uD83D\uDCE6", "Old roadmap", 1, 3); say(33, 3, "Everything here moved to the weekly plan", 120 * day); read(33) { it.copy(open_ = null, archived = true) }
    thread(34, "\uD83E\uDDEA", "Experiments", 2, 5); say(34, 5, "Leaving this for next year", 150 * day); read(34) { it.copy(open_ = null, archived = true) }
    for (id in listOf<Long>(24, 25, 26, 27, 28, 29, 30, 31)) server.set(id, dialog = { it.copy(open_ = if (id in 24..26) true else null) })

    server.sessions += listOf(
        AccountSession(id = 1, client_type = "android", device_name = "This phone", client_version = "0.1.0", current = true, last_active_at = now, city = "Lisbon", country = "Portugal"),
        AccountSession(id = 2, client_type = "macos", device_name = "Robin's MacBook", client_version = "0.9.0", last_active_at = now - 600, city = "Lisbon", country = "Portugal"),
        AccountSession(id = 3, client_type = "ios", device_name = "Robin's iPhone", client_version = "0.9.0", last_active_at = now - 3 * 86_400, city = "Porto", country = "Portugal"),
    )

    val clock = Executors.newSingleThreadScheduledExecutor { Thread(it, "made-up server").apply { isDaemon = true } }
    fun after(millis: Long, work: () -> Unit) { clock.schedule(work, millis, TimeUnit.MILLISECONDS) }
    server.onSent = { chat, text ->
        if (chat == 12L) { server.works(12, 6, AgentRunState.AGENT_RUN_STATE_WORKING); after(600) { answer(server, clock) } }
        if (chat == 11L) { after(700) { server.types(11, 2) }; after(2_600) { server.types(11, 2, on = false); server.post(11, 2, if (text.length < 12) "👍" else "Good, see you there then!") } }
    }
    madeUpServer = server; return server
}

/** Grows by a few letters ten times a second, as an agent's answer does. */
private fun answer(server: PretendServer, clock: java.util.concurrent.ScheduledExecutorService) {
    val parts = listOf(
        "Three things stand out:", "Opening a chat no longer measures rows on the main thread.", "Streaming answers only lay out the paragraph that is still growing, so long answers stay smooth.",
        "val row = drawing.measure(\n    message, width, before = row)\nrows[key] = row", "The list keeps its place when older messages load above it.", "Next I would test this on a cheap phone, because this computer hides slow code.",
    )
    fun upTo(count: Int): Pair<String, BlockContent> { var left = count; val out = Written(); for ((i, part) in parts.withIndex()) { if (left <= 0) break; part.take(left).let { if (i == 3) out.code(it) else out.text(it) }; left -= part.length }; return out.whole() }
    val all = parts.sumOf { it.length }; val first = upTo(7); val id = server.post(12, 6, first.first, first.second).id
    var at = 7; lateinit var step: () -> Unit
    step = { at += 7; val (text, blocks) = upTo(at); server.edit(12, id, text, blocks); if (at < all) clock.schedule(step, 100, TimeUnit.MILLISECONDS) else server.works(12, 6, AgentRunState.AGENT_RUN_STATE_IDLE) }
    clock.schedule(step, 100, TimeUnit.MILLISECONDS)
}
