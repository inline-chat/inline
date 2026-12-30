package chat.inline.android

import androidx.activity.compose.BackHandler
import androidx.annotation.StringRes
import androidx.compose.foundation.Image
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.requiredSize
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.saveable.listSaver
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.autofill.ContentType
import androidx.compose.ui.draw.clip
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.semantics.contentType
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import chat.inline.core.CodeSent
import chat.inline.core.SignInFailed
import chat.inline.ui.FormField
import chat.inline.ui.Inline
import chat.inline.ui.MainButton
import chat.inline.ui.Text
import chat.inline.ui.TextButton
import chat.inline.ui.floating
import chat.inline.ui.Type
import kotlinx.coroutines.launch

/** One question at a time: [content] asks, [next] answers. What went wrong with one [question] isn't shown at another. */
@Composable
private fun Step(question: Any, title: String, under: String?, ready: Boolean, next: suspend () -> Unit, content: @Composable ColumnScope.(wrong: Boolean, next: () -> Unit) -> Unit, below: @Composable () -> Unit = {}) {
    val words = LocalWords.current; val scope = rememberCoroutineScope(); val latest by rememberUpdatedState(next)
    var working by remember { mutableStateOf(false) }; var problem by remember(question) { mutableStateOf<String?>(null) }
    fun go() {
        if (working || !ready) return
        working = true; problem = null
        scope.launch { try { latest() } catch (failed: SignInFailed) { problem = failed.why ?: "" } finally { working = false } }
    }
    Column(Modifier.fillMaxSize().safeDrawingPadding().imePadding().padding(horizontal = 20.dp), horizontalAlignment = Alignment.CenterHorizontally) {
        Column(Modifier.weight(1f).widthIn(max = 420.dp).verticalScroll(rememberScrollState()).padding(top = 56.dp, bottom = 20.dp), Arrangement.spacedBy(10.dp), Alignment.CenterHorizontally) {
            Text(title, Modifier.semantics { heading() }, Type.title.copy(fontSize = Type.title.fontSize * 1.2f, lineHeight = Type.title.lineHeight * 1.2f), align = TextAlign.Center)
            under?.let { Text(it, Modifier.padding(horizontal = 12.dp), color = Inline.colors.quiet, align = TextAlign.Center) }
            Box(Modifier.size(8.dp))
            content(problem != null, { go() })
            problem?.let { Text(explain(it, words), Modifier.fillMaxWidth().padding(horizontal = 18.dp), Type.small, Inline.colors.danger) }
        }
        below()
        MainButton(words[R.string.next], Modifier.widthIn(max = 420.dp).fillMaxWidth().padding(top = 6.dp, bottom = 14.dp), ready, working, { go() })
    }
}

/** Someone who looks up the code in another app comes back to where they were, also if Android ended this one meanwhile. */
private val CodeSentSaver = listSaver<CodeSent?, String?>({ sent -> if (sent == null) emptyList() else listOf(sent.email, sent.challenge, sent.needsInvite.toString()) }, { if (it.isEmpty()) null else CodeSent(it[0]!!, it[1], it[2].toBoolean()) })

@Composable
fun SignInScreen(core: Core) {
    val words = LocalWords.current
    var begun by rememberSaveable { mutableStateOf(false) }; var email by rememberSaveable { mutableStateOf("") }; var code by rememberSaveable { mutableStateOf("") }; var invite by rememberSaveable { mutableStateOf("") }
    var sent by rememberSaveable(stateSaver = CodeSentSaver) { mutableStateOf(null) }
    val waiting = sent; val scope = rememberCoroutineScope(); var asking by remember { mutableStateOf(false) }
    fun again(email: String) { asking = true; scope.launch { try { sent = core.sendCode(email); code = ""; core.notices.show(words[R.string.new_code_sent]) } catch (failed: SignInFailed) { core.notices.show(explain(failed.why ?: "", words)) } finally { asking = false } } }
    fun back() { if (sent != null) { sent = null; code = "" } else begun = false }
    BackHandler(begun, { back() })
    if (!begun) return Welcome(core) { begun = true }
    if (waiting == null) Step(Unit, words[R.string.with_email], words[R.string.with_email_under], email.isNotBlank(), { sent = core.sendCode(email.trim()) }, { wrong, next ->
        Field(email, { email = it }, R.string.your_email, KeyboardOptions(autoCorrectEnabled = false, keyboardType = KeyboardType.Email, imeAction = ImeAction.Done), ContentType.EmailAddress, wrong, true, next)
    }) else Step(waiting, words[R.string.enter_code], words.with(R.string.code_sent, waiting.email), code.length >= DIGITS && (!waiting.needsInvite || invite.isNotBlank()), { core.signIn(waiting, code, invite.trim().ifEmpty { null }) }, { wrong, next ->
        if (waiting.needsInvite) Field(invite, { invite = it }, R.string.invite, KeyboardOptions(autoCorrectEnabled = false, keyboardType = KeyboardType.Ascii, imeAction = ImeAction.Next), null, wrong, true, next)
        Field(code, { new -> /* Some keyboards have the digits of their language. */ code = new.mapNotNull { it.digitToIntOrNull() }.joinToString("").take(DIGITS) }, R.string.code, KeyboardOptions(keyboardType = KeyboardType.Number, imeAction = ImeAction.Done), ContentType.SmsOtpCode, wrong, !waiting.needsInvite, next)
        // The last digit sends it.
        LaunchedEffect(code) { if (code.length == DIGITS) next() }
    }) { TextButton(words[R.string.new_code], enabled = !asking) { again(waiting.email) }; TextButton(words[R.string.other_email], onTap = { back() }) }
}

@Composable
private fun Welcome(core: Core, onStart: () -> Unit) {
    val words = LocalWords.current; val scope = rememberCoroutineScope()
    Column(Modifier.fillMaxSize().safeDrawingPadding().padding(horizontal = 20.dp), horizontalAlignment = Alignment.CenterHorizontally) {
        Column(Modifier.weight(1f), Arrangement.spacedBy(8.dp, Alignment.CenterVertically), Alignment.CenterHorizontally) {
            // An Android icon is half as big again as what is seen of it.
            val tile = RoundedCornerShape(21.dp)
            Box(Modifier.padding(bottom = 10.dp).size(84.dp).floating(tile).clip(tile), Alignment.Center) { for (part in listOf(R.drawable.icon_ground, R.drawable.icon_mark)) Image(painterResource(part), null, Modifier.requiredSize(126.dp)) }
            Text(words[R.string.welcome], Modifier.semantics { heading() }, Type.large, align = TextAlign.Center)
            Text(words[R.string.welcome_under], color = Inline.colors.quiet, align = TextAlign.Center)
        }
        demo?.let { open -> TextButton("Made-up account") { scope.launch { open(core) } } }
        MainButton(words[R.string.start], Modifier.widthIn(max = 420.dp).fillMaxWidth().padding(top = 6.dp, bottom = 14.dp), onTap = onStart)
    }
}

/** For a new account. */
@Composable
fun NameScreen(core: Core) {
    val words = LocalWords.current; val scope = rememberCoroutineScope(); var first by rememberSaveable { mutableStateOf("") }; var last by rememberSaveable { mutableStateOf("") }
    Step(Unit, words[R.string.your_name], null, first.isNotBlank(), { core.name(first.trim(), last.trim()) }, { wrong, next ->
        Field(first, { first = it }, R.string.first_name, KeyboardOptions(KeyboardCapitalization.Words, imeAction = ImeAction.Next), ContentType.PersonFirstName, wrong, true, next)
        Field(last, { last = it }, R.string.last_name, KeyboardOptions(KeyboardCapitalization.Words, imeAction = ImeAction.Done), ContentType.PersonLastName, false, false, next)
    }) { TextButton(words[R.string.sign_out]) { scope.launch { core.signOut() } } }
}

/** [focus]: writing can begin at once. */
@Composable
private fun Field(value: String, change: (String) -> Unit, @StringRes hint: Int, keyboard: KeyboardOptions, fill: ContentType?, wrong: Boolean, focus: Boolean, done: () -> Unit) {
    val focuser = remember { FocusRequester() }; val modifier = Modifier.focusRequester(focuser)
    LaunchedEffect(Unit) { if (focus) focuser.requestFocus() }
    FormField(value, change, LocalWords.current[hint], if (fill != null) modifier.semantics { contentType = fill } else modifier, wrong = wrong, keyboard = keyboard, onDone = done)
}

/** [why] is the server's name for the problem, empty when it couldn't be reached. */
private fun explain(why: String, words: Words): String = when (why) {
    "" -> words[R.string.unreachable]
    "EMAIL_INVALID" -> words[R.string.wrong_email]
    "EMAIL_CODE_INVALID", "EMAIL_CODE_EMPTY" -> words[R.string.wrong_code]
    "INVITE_CODE_REQUIRED", "INVITE_CODE_INVALID", "INVITE_CODE_NOT_FOUND", "INVITE_CODE_TAKEN" -> words[R.string.wrong_invite]
    "FLOOD" -> words[R.string.too_often]
    else -> words.with(R.string.did_not_work, why)
}

private const val DIGITS = 6
