package chat.inline.ui

import androidx.annotation.DrawableRes
import androidx.compose.foundation.Image
import androidx.compose.foundation.layout.size
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.ColorFilter
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp

/** Our own set, drawn with one round line of the same width. */
enum class Icons(@param:DrawableRes internal val id: Int) {
    Back(R.drawable.ic_back), Close(R.drawable.ic_close), Plus(R.drawable.ic_plus), Send(R.drawable.ic_send), Down(R.drawable.ic_down), Next(R.drawable.ic_next), Search(R.drawable.ic_search), Check(R.drawable.ic_check), Pick(R.drawable.ic_pick), More(R.drawable.ic_more),
    Chats(R.drawable.ic_chats), Open(R.drawable.ic_open), Compose(R.drawable.ic_compose), Archive(R.drawable.ic_archive), Pin(R.drawable.ic_pin), Unpin(R.drawable.ic_unpin), Unread(R.drawable.ic_unread), Bell(R.drawable.ic_bell), Mute(R.drawable.ic_mute),
    Reply(R.drawable.ic_reply), Forward(R.drawable.ic_forward), Thread(R.drawable.ic_thread), Copy(R.drawable.ic_copy), Edit(R.drawable.ic_edit), Trash(R.drawable.ic_trash), Retry(R.drawable.ic_retry), Smile(R.drawable.ic_smile), Follow(R.drawable.ic_follow),
    Person(R.drawable.ic_person), People(R.drawable.ic_people), Home(R.drawable.ic_home), Settings(R.drawable.ic_settings), Look(R.drawable.ic_look), Device(R.drawable.ic_device), Help(R.drawable.ic_help), Info(R.drawable.ic_info), Leave(R.drawable.ic_leave),
    At(R.drawable.ic_at), Heart(R.drawable.ic_heart), Globe(R.drawable.ic_globe), Lock(R.drawable.ic_lock), Mail(R.drawable.ic_mail), Parts(R.drawable.ic_parts),
    Play(R.drawable.ic_play), Pause(R.drawable.ic_pause), Stop(R.drawable.ic_stop), Save(R.drawable.ic_save), Share(R.drawable.ic_share), Photo(R.drawable.ic_photo), Camera(R.drawable.ic_camera), File(R.drawable.ic_file), Link(R.drawable.ic_link), Select(R.drawable.ic_select), Speed(R.drawable.ic_speed), Mic(R.drawable.ic_mic),
}

/** [label] is for a screen reader. Null when words beside it say the same. */
@Composable
fun Icon(icon: Icons, label: String?, modifier: Modifier = Modifier, size: Dp = 24.dp, color: Color = Inline.colors.text) =
    Image(painterResource(icon.id), label, modifier.size(size), colorFilter = ColorFilter.tint(color))
