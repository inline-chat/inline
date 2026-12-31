package chat.inline.android

import android.content.Context
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.Stable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.LifecycleResumeEffect
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import chat.inline.core.Account
import chat.inline.core.engine.ConnectionLost
import chat.inline.core.engine.Link
import chat.inline.core.engine.NoAnswer
import chat.inline.protocol.BotCapability
import chat.inline.protocol.BotChatSettingsDocument
import chat.inline.protocol.BotChatSettingsInfo
import chat.inline.protocol.BotChatSettingsItem
import chat.inline.protocol.BotChatSettingsProblem
import chat.inline.protocol.BotChatSettingsResponse
import chat.inline.protocol.BotChatSettingsValue
import chat.inline.protocol.MessageActionAlert
import chat.inline.protocol.MessageActionResponseUi
import chat.inline.protocol.User
import chat.inline.ui.Card
import chat.inline.ui.CardRow
import chat.inline.ui.Empty
import chat.inline.ui.FaceRow
import chat.inline.ui.Icon
import chat.inline.ui.Icons
import chat.inline.ui.Inline
import chat.inline.ui.Question
import chat.inline.ui.Spinner
import chat.inline.ui.SwitchRow
import chat.inline.ui.Text
import chat.inline.ui.TextButton
import chat.inline.ui.Tile
import chat.inline.ui.Type
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.launch
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull

/** What a bot wants to say to whoever pressed something of its. */
internal suspend fun Core.tell(ui: MessageActionResponseUi, context: Context, /** How long it took to answer. */ seconds: Long, alert: (MessageActionAlert) -> Unit) {
    ui.toast?.text?.ifBlank { null }?.let { notices.show(it) }
    ui.alert?.let(alert)
    // Whoever pressed long ago does something else by now, and a page that opens by itself would be in the way. Its address can be a secret, so it is neither kept nor logged.
    ui.open_url?.let { to ->
        if (seconds > 30) return@let
        // This address is the computer the agent runs on. Here it would be the phone, where anything can listen.
        if (own(to.url)) { val say = to.unreachable_text?.ifBlank { null } ?: words.value[R.string.not_from_here]; if (ui.alert == null) alert(MessageActionAlert(title = to.host_label?.ifBlank { null }?.let { words.value.with(R.string.only_opens_on, it) }, text = say)) else notices.show(say) }
        else if (!open(context, to.url)) notices.show(words.value[R.string.no_app])
    }
}

/** The address of whatever opens it. */
internal fun own(url: String): Boolean {
    // Read as a browser reads it. What isn't on the web isn't opened at all.
    val host = url.toHttpUrlOrNull()?.host?.trimEnd('.') ?: return false
    return host == "localhost" || host.endsWith(".localhost") || host == "::1" || host == "0:0:0:0:0:0:0:1" || host == "0.0.0.0" || host == "::" || host.startsWith("127.")
}

/** How one bot is set in a chat. The bot says itself what there is, and it can change while someone looks at it. */
@Stable private class Tuning(private val core: Core, private val account: Account, private val chat: Long, private val bot: Long, private val context: Context, private val scope: CoroutineScope) {
    var document by mutableStateOf<BotChatSettingsDocument?>(null); private set
    /** Why there is nothing to show. */
    var problem by mutableStateOf<String?>(null); private set
    /** The one that is being changed. */
    var busy by mutableStateOf<String?>(null); private set
    var alert by mutableStateOf<MessageActionAlert?>(null)
    private val words get() = core.words.value

    suspend fun load() { if (busy == null) try { take(account.settings(chat, bot), asked = false) } catch (stopped: CancellationException) { throw stopped } catch (trouble: Exception) { if (document == null) problem = say(trouble) } }
    private fun say(trouble: Exception) = words[if (trouble is ConnectionLost || trouble is NoAnswer) R.string.no_connection else R.string.refused]

    private suspend fun take(new: BotChatSettingsResponse, asked: Boolean) {
        new.document?.let { document = it; problem = null }
        val wrong = new.problem ?: return; wrong.current_document?.let { document = it }
        // What it was changed from isn't so any more. Now the right one is on screen.
        val say = wrong.message.ifBlank { words[if (wrong.code == BotChatSettingsProblem.Code.UNREACHABLE) R.string.agent_unreachable else R.string.refused] }
        if (asked) scope.launch { core.notices.show(say) } else if (document == null) problem = say
    }

    fun change(item: String, value: BotChatSettingsValue?) {
        val now = document ?: return; if (busy != null) return
        busy = item; val since = System.nanoTime()
        scope.launch {
            try { val answer = account.set(chat, bot, item, value, now.revision); take(answer, asked = true); busy = null; answer.ui?.let { core.tell(it, context, (System.nanoTime() - since) / 1_000_000_000) { alert = it } } }
            catch (stopped: CancellationException) { throw stopped } catch (trouble: Exception) { core.notices.show(say(trouble)) } finally { busy = null }
        }
    }
}

/** One of several that something can be. */
private class Option(val value: String, val title: String, val under: String?, val off: Boolean)
private fun BotChatSettingsItem.options(): List<Option>? = select?.options?.map { Option(it.value_, it.label, it.description, it.disabled) } ?: folder?.recent_folders?.map { Option(it.value_, it.label, it.parent_hint, it.disabled) }
private fun BotChatSettingsItem.now(): String? = select?.value_ ?: folder?.value_

/** The agents of a chat, and how they are set there: the model that one uses, the folder it works in, and what else it offers. */
@Composable
internal fun AgentScreen(core: Core, inline: Core.State.SignedIn, chat: Long, way: Way) {
    val account = inline.account; val words = LocalWords.current; val link by account.link.collectAsStateWithLifecycle(); val scope = rememberCoroutineScope(); val context = LocalContext.current
    var bots by remember(chat) { mutableStateOf<List<User>?>(null) }; var failed by remember { mutableStateOf(false) }; var choosing by remember { mutableStateOf<Pair<Tuning, BotChatSettingsItem>?>(null) }
    LaunchedEffect(link) { if (bots == null && (link == Link.Online || !failed)) { failed = false; failed = !account.online() || !quietly { bots = account.bots(chat).filter { one -> one.capabilities.any { it.kind == BotCapability.Kind.CHAT_SETTINGS } }.mapNotNull { it.bot } } } }
    // Someone can have been elsewhere to change it, such as on a page where one signs in.
    var back by remember { mutableIntStateOf(0) }; LifecycleResumeEffect(chat) { back++; onPauseOrDispose {} }
    Box {
        Cards(words[R.string.agent_settings], way::back) {
            val all = bots
            when {
                all == null -> if (failed) Text(words[R.string.no_connection], Modifier.padding(40.dp), color = Inline.colors.quiet, align = TextAlign.Center) else Box(Modifier.fillMaxWidth().padding(40.dp), Alignment.Center) { Spinner(color = Inline.colors.quiet) }
                all.isEmpty() -> Empty(Icons.Settings, words[R.string.no_agent_settings], under = words[R.string.no_agent_settings_under])
                else -> for (bot in all) key(bot.id) {
                    val set = remember { Tuning(core, account, chat, bot.id, context, scope) }; LaunchedEffect(back, link) { if (link == Link.Online || set.document == null) set.load() }
                    Card { FaceRow(bot.face(), words.name(bot), under = bot.username?.ifBlank { null }?.let { "@$it" }, size = 44.dp) }
                    Sections(set, words, scope) { choosing = set to it }
                    set.alert?.let { alert -> Question(alert.title?.ifBlank { null }, alert.text, words[R.string.ok], null, danger = false, onNo = { set.alert = null }) { set.alert = null } }
                }
            }
        }
        choosing?.let { (set, item) -> Sheet({ choosing = null }) { close ->
            Text(item.label.orEmpty(), Modifier.padding(start = 20.dp, bottom = 6.dp).semantics { heading() }, Type.title); val all = item.options().orEmpty()
            LazyColumn(Modifier.fillMaxWidth().heightIn(max = 480.dp)) { itemsIndexed(all, key = { i, _ -> i }) { i, one ->
                val on = one.value == item.now()
                CardRow(one.title, Modifier.semantics { selected = on }, under = one.under, last = i == all.size - 1, color = if (one.off) Inline.colors.faint else Inline.colors.text, enabled = !one.off, onTap = { close(); if (!on) set.change(item.id, BotChatSettingsValue(string_value = one.value)) }) { if (on) Icon(Icons.Check, null, size = 20.dp, color = Inline.colors.accent) }
            } }
        } }
    }
}

@Composable
private fun ColumnScope.Sections(set: Tuning, words: Words, scope: CoroutineScope, choose: (BotChatSettingsItem) -> Unit) {
    val document = set.document; val problem = set.problem
    if (document == null) {
        if (problem == null) Box(Modifier.fillMaxWidth().padding(24.dp), Alignment.Center) { Spinner(color = Inline.colors.quiet) }
        else { Text(problem, Modifier.padding(horizontal = 32.dp), color = Inline.colors.quiet, align = TextAlign.Center); TextButton(words[R.string.try_again]) { scope.launch { set.load() } } }
        return
    }
    for (section in document.sections) if (section.items.isNotEmpty()) key(section.id) {
        Card(title = section.title?.ifBlank { null }, note = section.description?.ifBlank { null }) { section.items.forEachIndexed { i, item -> key(item.id) { Item(item, set, words, i == section.items.size - 1, choose) } } }
    }
}

@Composable
private fun Item(item: BotChatSettingsItem, set: Tuning, words: Words, last: Boolean, choose: (BotChatSettingsItem) -> Unit) {
    val title = item.label.orEmpty(); val under = (if (item.disabled) item.disabled_reason?.ifBlank { null } else null) ?: item.description?.ifBlank { null }; val colors = Inline.colors; val busy = set.busy == item.id; val off = item.disabled || set.busy != null
    val wait: @Composable androidx.compose.foundation.layout.RowScope.() -> Unit = { if (busy) Spinner(size = 16.dp, color = colors.quiet) }
    val toggle = item.toggle; val info = item.info; val button = item.button; val options = item.options()
    when {
        toggle != null -> if (item.disabled) CardRow(title, under = under, value = words[if (toggle.value_) R.string.on else R.string.off], color = colors.quiet, last = last)
            // What was tapped shows at once, and goes back if the bot doesn't want it.
            else SwitchRow(title, toggle.value_ != busy, under = under, last = last) { set.change(item.id, BotChatSettingsValue(bool_value = it)) }
        options != null -> CardRow(title, under = under, value = options.find { it.value == item.now() }?.title ?: "", color = if (item.disabled) colors.quiet else colors.text, more = !item.disabled && !busy, last = last, enabled = !off && options.isNotEmpty(), onTap = if (item.disabled) null else { { choose(item) } }, end = wait)
        info != null -> CardRow(title.ifEmpty { info.text }, under = if (title.isEmpty()) under else listOfNotNull(info.text.ifBlank { null }, under).joinToString("\n"), color = tone(info.tone), last = last)
        button != null -> CardRow(title, under = under, color = if (item.disabled) colors.faint else colors.accent, last = last, more = button.opens_url && !busy, enabled = !off, onTap = if (item.disabled) null else { { set.change(item.id, null) } }, end = wait)
        // Something that came with a newer version.
        else -> CardRow(title, under = words[R.string.unknown_setting], color = colors.quiet, last = last)
    }
}

@Composable
private fun tone(of: BotChatSettingsInfo.Tone): Color = when (of) { BotChatSettingsInfo.Tone.SUCCESS -> Tile.Green; BotChatSettingsInfo.Tone.WARNING -> Tile.Orange; BotChatSettingsInfo.Tone.ERROR -> Inline.colors.danger; else -> Inline.colors.text }
