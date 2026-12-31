package chat.inline.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.interaction.DragInteraction
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.platform.LocalSoftwareKeyboardController
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.VisualTransformation
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp

/** Text to write in, as plain as it gets. The parts below and the field in a chat are made of it. */
@Composable
fun PlainField(
    text: String, onChange: (String) -> Unit, hint: String, modifier: Modifier = Modifier, style: TextStyle = Type.body, lines: Int = 1, enabled: Boolean = true, keyboard: KeyboardOptions = KeyboardOptions.Default,
    onDone: (() -> Unit)? = null, look: VisualTransformation = VisualTransformation.None, center: Boolean = false,
) {
    val colors = Inline.colors; val done = onDone?.let { { it() } }
    BasicTextField(
        text, onChange, modifier, enabled, textStyle = style.copy(color = colors.text, textAlign = if (center) TextAlign.Center else TextAlign.Unspecified), keyboardOptions = keyboard, singleLine = lines == 1, maxLines = lines, visualTransformation = look,
        keyboardActions = KeyboardActions(onDone = { done?.invoke() }, onGo = { done?.invoke() }, onNext = { if (done != null) done() else defaultKeyboardAction(ImeAction.Next) }, onSearch = { done?.invoke() }, onSend = { done?.invoke() }),
        cursorBrush = SolidColor(colors.accent),
        decorationBox = { field -> Box(contentAlignment = if (center) Alignment.Center else Alignment.CenterStart) { if (text.isEmpty()) Text(hint, style = style, color = colors.quiet.copy(alpha = 0.45f), lines = 1); field() } },
    )
}

/** [asked]: takes the keyboard whenever this goes up. */
@Composable
fun SearchField(text: String, onChange: (String) -> Unit, hint: String, clear: String, modifier: Modifier = Modifier, busy: Boolean = false, asked: Int = 0) {
    val focuser = remember { FocusRequester() }; val phone = LocalSoftwareKeyboardController.current
    LaunchedEffect(asked) { if (asked > 0) { focuser.requestFocus(); phone?.show() } }
    Row(modifier.fillMaxWidth().height(44.dp).floating().padding(start = 14.dp, end = 4.dp), Arrangement.spacedBy(8.dp), Alignment.CenterVertically) {
        Icon(Icons.Search, null, size = 20.dp, color = Inline.colors.quiet)
        PlainField(text, onChange, hint, Modifier.weight(1f).focusRequester(focuser), keyboard = KeyboardOptions(imeAction = ImeAction.Search), onDone = { phone?.hide() })
        if (busy) Spinner(Modifier.padding(9.dp), color = Inline.colors.quiet)
        else if (text.isNotEmpty()) Box(Modifier.size(36.dp).tap(CircleShape) { onChange("") }, Alignment.Center) { Icon(Icons.Close, clear, size = 17.dp, color = Inline.colors.quiet) }
    }
}

/** What was found is hidden behind the keyboard, so it goes when someone moves [list]. */
@Composable
fun HideKeyboard(list: LazyListState) {
    val phone = LocalSoftwareKeyboardController.current
    LaunchedEffect(list) { list.interactionSource.interactions.collect { if (it is DragInteraction.Start) phone?.hide() } }
}

/** For one thing that is asked for, such as an email address. */
@Composable
fun FormField(
    text: String, onChange: (String) -> Unit, hint: String, modifier: Modifier = Modifier, enabled: Boolean = true, wrong: Boolean = false, keyboard: KeyboardOptions = KeyboardOptions.Default, style: TextStyle = Type.body, onDone: (() -> Unit)? = null,
) = Box(modifier.fillMaxWidth().height(52.dp).background(Inline.colors.fill, CircleShape).border(1.dp, if (wrong) Inline.colors.danger else Color.Transparent, CircleShape).padding(horizontal = 20.dp), Alignment.Center) {
    PlainField(text, onChange, hint, Modifier.fillMaxWidth(), style, enabled = enabled, keyboard = keyboard, onDone = onDone, center = true)
}
