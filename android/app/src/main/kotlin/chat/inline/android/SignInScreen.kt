package chat.inline.android

import androidx.annotation.StringRes
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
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
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.contentType
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.unit.dp
import chat.inline.core.CodeSent
import chat.inline.core.SignInFailed
import kotlinx.coroutines.launch

/** One question at a time: [content] asks, [next] answers. What went wrong with one [question] isn't shown at another. */
@Composable
private fun Step(question: Any, ready: Boolean, next: suspend () -> Unit, content: @Composable (Modifier, () -> Unit) -> Unit, below: @Composable () -> Unit) {
    val scope = rememberCoroutineScope(); val latest by rememberUpdatedState(next)
    var working by remember { mutableStateOf(false) }; var problem by remember(question) { mutableStateOf<String?>(null) }
    fun go() {
        if (working || !ready) return
        working = true; problem = null
        scope.launch { try { latest() } catch (failed: SignInFailed) { problem = failed.why ?: "" } finally { working = false } }
    }
    Column(Modifier.fillMaxSize().safeDrawingPadding().imePadding().verticalScroll(rememberScrollState()).padding(24.dp), Arrangement.spacedBy(16.dp, Alignment.CenterVertically), Alignment.CenterHorizontally) {
        val wide = Modifier.widthIn(max = 420.dp).fillMaxWidth()
        Text(stringResource(R.string.app_name), style = MaterialTheme.typography.headlineMedium)
        content(wide, ::go)
        problem?.let { Text(explain(it), wide, color = MaterialTheme.colorScheme.error) }
        Button(::go, wide, enabled = !working && ready) { Text(stringResource(R.string.next)) }
        below()
    }
}

/** Someone who looks up the code in another app comes back to where they were, also if Android ended this one meanwhile. */
private val CodeSentSaver = listSaver<CodeSent?, String?>({ sent -> if (sent == null) emptyList() else listOf(sent.email, sent.challenge, sent.needsInvite.toString()) }, { if (it.isEmpty()) null else CodeSent(it[0]!!, it[1], it[2].toBoolean()) })

@Composable
fun SignInScreen(core: Core) {
    val scope = rememberCoroutineScope()
    var email by rememberSaveable { mutableStateOf("") }; var code by remember { mutableStateOf("") }; var invite by rememberSaveable { mutableStateOf("") }
    var sent by rememberSaveable(stateSaver = CodeSentSaver) { mutableStateOf(null) }
    val waiting = sent
    Step(waiting == null, if (waiting == null) email.isNotBlank() else code.isNotBlank(), {
        if (waiting == null) sent = core.sendCode(email.trim()) else core.signIn(waiting, code.trim(), invite.trim().ifEmpty { null })
    }, { wide, next ->
        if (waiting == null) Field(email, { email = it }, R.string.email, wide, KeyboardType.Email, ContentType.EmailAddress, next)
        else {
            Text(stringResource(R.string.code_sent, waiting.email), wide)
            if (waiting.needsInvite) Field(invite, { invite = it }, R.string.invite, wide, KeyboardType.Ascii, null, next)
            Field(code, { code = it }, R.string.code, wide, KeyboardType.Number, ContentType.SmsOtpCode, next)
        }
    }) {
        if (waiting != null) TextButton({ sent = null; code = "" }) { Text(stringResource(R.string.other_email)) }
        demo?.let { open -> TextButton({ scope.launch { open(core) } }) { Text("Made-up account") } }
    }
}

/** For a new account. */
@Composable
fun NameScreen(core: Core) {
    val scope = rememberCoroutineScope(); var first by rememberSaveable { mutableStateOf("") }; var last by rememberSaveable { mutableStateOf("") }
    Step(Unit, first.isNotBlank(), { core.name(first.trim(), last.trim()) }, { wide, next ->
        Text(stringResource(R.string.your_name), wide)
        Field(first, { first = it }, R.string.first_name, wide, KeyboardType.Text, ContentType.PersonFirstName, next)
        Field(last, { last = it }, R.string.last_name, wide, KeyboardType.Text, ContentType.PersonLastName, next)
    }) { TextButton({ scope.launch { core.signOut() } }) { Text(stringResource(R.string.sign_out)) } }
}

@Composable
private fun Field(value: String, change: (String) -> Unit, @StringRes label: Int, modifier: Modifier, keyboard: KeyboardType, fill: ContentType?, done: () -> Unit) {
    val filled = if (fill != null) modifier.semantics { contentType = fill } else modifier
    OutlinedTextField(value, change, filled, label = { Text(stringResource(label)) }, singleLine = true, keyboardOptions = KeyboardOptions(keyboardType = keyboard, imeAction = ImeAction.Done), keyboardActions = KeyboardActions { done() })
}

/** [why] is the server's name for the problem, empty when it couldn't be reached. */
@Composable
private fun explain(why: String): String = when (why) {
    "" -> stringResource(R.string.unreachable)
    "EMAIL_INVALID" -> stringResource(R.string.wrong_email)
    "EMAIL_CODE_INVALID", "EMAIL_CODE_EMPTY" -> stringResource(R.string.wrong_code)
    "INVITE_CODE_REQUIRED", "INVITE_CODE_INVALID", "INVITE_CODE_NOT_FOUND", "INVITE_CODE_TAKEN" -> stringResource(R.string.wrong_invite)
    "FLOOD" -> stringResource(R.string.too_often)
    else -> stringResource(R.string.did_not_work, why)
}
