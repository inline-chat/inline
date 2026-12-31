package chat.inline.android

import android.content.SharedPreferences

/** What Android would keep in a file. */
class Memory : SharedPreferences {
    private val kept = HashMap<String, Any?>()
    override fun getAll(): MutableMap<String, *> = HashMap(kept)
    override fun getString(key: String, other: String?) = kept[key] as String? ?: other
    @Suppress("UNCHECKED_CAST") override fun getStringSet(key: String, other: MutableSet<String>?) = kept[key] as MutableSet<String>? ?: other
    override fun getInt(key: String, other: Int) = kept[key] as Int? ?: other
    override fun getLong(key: String, other: Long) = kept[key] as Long? ?: other
    override fun getFloat(key: String, other: Float) = kept[key] as Float? ?: other
    override fun getBoolean(key: String, other: Boolean) = kept[key] as Boolean? ?: other
    override fun contains(key: String) = key in kept
    override fun registerOnSharedPreferenceChangeListener(listener: SharedPreferences.OnSharedPreferenceChangeListener) = Unit
    override fun unregisterOnSharedPreferenceChangeListener(listener: SharedPreferences.OnSharedPreferenceChangeListener) = Unit
    override fun edit() = object : SharedPreferences.Editor {
        private val new = HashMap(kept); private fun put(key: String, value: Any?) = apply { if (value == null) new -= key else new[key] = value }
        override fun putString(key: String, value: String?) = put(key, value)
        override fun putStringSet(key: String, value: MutableSet<String>?) = put(key, value)
        override fun putInt(key: String, value: Int) = put(key, value)
        override fun putLong(key: String, value: Long) = put(key, value)
        override fun putFloat(key: String, value: Float) = put(key, value)
        override fun putBoolean(key: String, value: Boolean) = put(key, value)
        override fun remove(key: String) = put(key, null)
        override fun clear() = apply { new.clear() }
        override fun commit(): Boolean { kept.clear(); kept.putAll(new); return true }
        override fun apply() { commit() }
    }
}
