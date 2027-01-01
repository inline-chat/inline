package chat.inline.android

import android.Manifest
import android.annotation.SuppressLint
import android.app.Activity
import android.content.ActivityNotFoundException
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import android.os.PowerManager
import android.provider.Settings
import androidx.activity.compose.LocalActivity
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.layout.Box
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.platform.LocalContext
import androidx.lifecycle.compose.LifecycleResumeEffect
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import chat.inline.core.data.Listed
import chat.inline.protocol.DialogNotificationSettings
import chat.inline.protocol.NotificationSettings.Mode
import chat.inline.ui.Card
import chat.inline.ui.CardRow
import chat.inline.ui.Choice
import chat.inline.ui.ChoiceRow
import chat.inline.ui.Icon
import chat.inline.ui.Icons
import chat.inline.ui.Inline
import chat.inline.ui.Menu
import chat.inline.ui.SwitchRow

/** What the person is told of, on all their devices, and what this phone does about it. */
@Composable
fun NotifyScreen(core: Core, inline: Core.State.SignedIn, way: Way) {
    val words = LocalWords.current; val context = LocalContext.current; val now by inline.account.notifying.collectAsStateWithLifecycle(); val push by core.google.way.collectAsStateWithLifecycle(); val standby by core.standby.collectAsStateWithLifecycle()
    // Both are changed in the phone's settings, so they are looked at again whenever someone comes back from there.
    var allowed by remember { mutableStateOf(core.bell.allowed) }; var awake by remember { mutableStateOf(isExempt(context)) }
    LifecycleResumeEffect(Unit) { allowed = core.bell.allowed; awake = isExempt(context); core.lookAgain(); onPauseOrDispose {} }
    val ask = rememberAsk(core) { allowed = core.bell.allowed }
    Cards(words[R.string.notifications], way::back) {
        if (!allowed) Card(note = words[R.string.notify_off_under]) { CardRow(words[R.string.notify_turn_on], icon = { Icon(Icons.Bell, null, color = Inline.colors.accent) }, color = Inline.colors.accent, last = true, onTap = { ask() }) }
        // Without the server nobody knows how it is set, and what is tapped would come to nothing.
        now?.let { how ->
            val all = listOf(Mode.MODE_ALL to R.string.notify_all, Mode.MODE_MENTIONS to R.string.notify_to_you, Mode.MODE_ONLY_MENTIONS to R.string.notify_mentions, Mode.MODE_NONE to R.string.notify_nothing)
            // One that older apps set.
            val mode = when (val it = how.mode) { null, Mode.MODE_UNSPECIFIED -> Mode.MODE_ALL; Mode.MODE_IMPORTANT_ONLY -> Mode.MODE_MENTIONS; else -> it }
            Card(title = words[R.string.notify_me], note = words[R.string.notify_me_under]) { all.forEachIndexed { i, (one, name) -> ChoiceRow(words[name], mode == one, i == all.size - 1) { inline.act { notify(how.copy(mode = one, disable_dm_notifications = one == Mode.MODE_ONLY_MENTIONS)) } } } }
            Card {
                SwitchRow(words[R.string.reactions], how.reactions == true, under = words[R.string.notify_reactions_under]) { on -> inline.act { notify(how.copy(reactions = on)) } }
                SwitchRow(words[R.string.notify_sounds], how.silent != true, last = true) { on -> inline.act { notify(how.copy(silent = !on)) } }
            }
        }
        val own = push == Google.Way.Off
        Card(title = words[R.string.this_phone], note = if (own) words[R.string.standby_under] else null) {
            CardRow(words[R.string.notify_phone], more = true, last = !own, onTap = { settings(context, Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).putExtra(Settings.EXTRA_APP_PACKAGE, context.packageName)) })
            if (own) {
                SwitchRow(words[R.string.standby], standby, last = !standby || awake) { core.standby(it) }
                if (standby && !awake) CardRow(words[R.string.standby_asleep], under = words[R.string.standby_asleep_under], lines = 3, more = true, last = true, onTap = { settings(context, Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS)) })
            }
        }
    }
}

/** For one chat, among what can be done about it. */
@Composable
internal fun NotifyRow(inline: Core.State.SignedIn, one: Listed) {
    val words = LocalWords.current; var menu by remember { mutableStateOf(false) }; val now = one.dialog.notification_settings?.mode?.takeIf { it != DialogNotificationSettings.Mode.MODE_UNSPECIFIED }
    val all = listOf(null to R.string.notify_default, DialogNotificationSettings.Mode.MODE_ALL to R.string.notify_all, DialogNotificationSettings.Mode.MODE_MENTIONS to R.string.notify_answers, DialogNotificationSettings.Mode.MODE_NONE to R.string.notify_nothing)
    Box {
        CardRow(words[R.string.notifications], icon = { Icon(if (one.muted) Icons.Mute else Icons.Bell, null, color = Inline.colors.accent) }, value = words[all.first { it.first == now || it.first == null && all.none { some -> some.first == now } }.second], onTap = { menu = true })
        Menu(menu, { menu = false }, all.map { (mode, name) -> Choice(words[name], chosen = mode == now, apart = mode == DialogNotificationSettings.Mode.MODE_ALL) { inline.act { notify(one.id, mode) } } })
    }
}

/** Asks by itself after signing in, and once more a week later if the answer was no. Android itself lets nobody ask more often. */
@Composable
internal fun AskToNotify(core: Core) {
    val context = LocalContext.current; val ask = rememberAsk(core, direct = true) {}
    LaunchedEffect(Unit) { if (Build.VERSION.SDK_INT >= 33 && core.real && context.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED && core.mayAsk()) ask() }
}

/** Android's own question, or its settings where it doesn't ask any more. [direct]: nobody tapped for it, so nothing else opens. */
@Composable
private fun rememberAsk(core: Core, direct: Boolean = false, onAnswer: () -> Unit): () -> Unit {
    val context = LocalContext.current; val activity = LocalActivity.current
    val launcher = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { yes -> core.lookAgain(); onAnswer(); if (!yes && !direct && activity?.let(::asksNoMore) != false) phoneSettings(context) }
    return { if (Build.VERSION.SDK_INT >= 33 && context.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) launcher.launch(Manifest.permission.POST_NOTIFICATIONS) else if (!direct) phoneSettings(context) }
}
@SuppressLint("InlinedApi") private fun asksNoMore(activity: Activity) = !activity.shouldShowRequestPermissionRationale(Manifest.permission.POST_NOTIFICATIONS)
private fun phoneSettings(context: Context) = settings(context, Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).putExtra(Settings.EXTRA_APP_PACKAGE, context.packageName))
private fun settings(context: Context, what: Intent) { try { context.startActivity(what) } catch (_: ActivityNotFoundException) { try { context.startActivity(Intent(Settings.ACTION_SETTINGS)) } catch (_: ActivityNotFoundException) {} } }
private fun isExempt(context: Context) = context.getSystemService(PowerManager::class.java).isIgnoringBatteryOptimizations(context.packageName)
