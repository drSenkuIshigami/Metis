package com.superproductivity.superproductivity

import android.content.Context
import android.os.Build
import android.webkit.WebView
import java.io.File
import java.security.KeyStore
import org.json.JSONArray
import org.json.JSONObject

/** The active profile is pinned for the lifetime of the native process. */
internal object MetisProfileStorage {
    private const val PREFS = "metis_profiles"
    private const val DEFAULT = "Default"
    var active: String = DEFAULT
        private set
    @Volatile var switching = false
        private set
    private val validName = Regex("[A-Za-z0-9][A-Za-z0-9 _-]{0,39}")
    private val reservedWindowsName = Regex("^(con|prn|aux|nul|com[1-9]|lpt[1-9])$", RegexOption.IGNORE_CASE)
    private fun isValidProfileName(value: String): Boolean =
        value == value.trim() && validName.matches(value) && !reservedWindowsName.matches(value)
    val supported: Boolean get() = Build.VERSION.SDK_INT >= 28

    private fun registry(context: Context) =
        context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)

    fun initialize(context: Context) {
        if (!supported) return
        active = registry(context).getString("active", DEFAULT) ?: DEFAULT
        check(isValidProfileName(active))
        if (active != DEFAULT) WebView.setDataDirectorySuffix(name("webview"))
    }

    private fun prefix(profile: String): String =
        "metis-profile-" + profile.replace(' ', '_').lowercase(java.util.Locale.ROOT) + "-"

    fun name(base: String): String = if (active == DEFAULT) base else prefix(active) + base

    fun profiles(context: Context): List<String> {
        val values = JSONArray(registry(context).getString("names", "[]"))
        return listOf(DEFAULT) + (0 until values.length()).map { values.getString(it) }
            .filter { isValidProfileName(it) && !it.equals(DEFAULT, ignoreCase = true) }
            .sortedWith(String.CASE_INSENSITIVE_ORDER)
    }

    @Synchronized
    fun wifiDeviceId(context: Context): String {
        val settings = registry(context)
        settings.getString("wifiDeviceId", null)?.let { return it }
        val id = java.util.UUID.randomUUID().toString().replace("-", "")
        check(settings.edit().putString("wifiDeviceId", id).commit())
        return id
    }

    @Synchronized
    fun setWifiProfiles(context: Context, deviceId: String, names: String) {
        require(deviceId.matches(Regex("[a-f0-9]{32}|[a-f0-9]{64}")))
        val selected = JSONArray(names)
        val available = profiles(context)
        require((0 until selected.length()).all { selected.getString(it) in available })
        val settings = registry(context)
        val choices = JSONObject(settings.getString("wifiProfiles", "{}")!!)
        choices.put(deviceId, selected)
        check(settings.edit().putString("wifiProfiles", choices.toString()).commit())
        if (supported && (0 until selected.length()).none { selected.getString(it) == active }) {
            com.superproductivity.plugins.webdavhttp.MetisPhoneWorkspace.pauseDevice(context, deviceId)
        }
    }

    @Synchronized
    fun remove(context: Context, requested: String) {
        val names = profiles(context)
        require(supported && !switching && requested in names &&
            !requested.equals(DEFAULT, true) && !requested.equals(active, true))
        val prefix = prefix(requested)
        require(names.none { it != requested && prefix(it) == prefix })

        // Use exact storage names. A profile called Work-2 shares a prefix with Work.
        val preferences = listOf(
            "metis_wifi", "metis_phone_workspace", "metis_local_biometric",
            "metis_capture_protection", "metis_network_policy", "metis_notification_privacy",
            "metis_widget_privacy", "SuperProductivityWidget", "SuperProductivityWidgetDone",
            "SuperProductivityAlarms", "SuperProductivityRepeatReminders", "SuperProductivityTracking",
            "SuperProductivitySync", "SuperProductivityReminderSettings", "SuperProductivityCapture",
            "SuperProductivityNotificationActions", "SuperProductivityReminderDone", "SuperProductivityReminderSnooze",
            "SuperProductivityReminderTap", "SuperProductivityShare", "task_list_widget",
        )
        for (base in preferences) {
            val key = prefix + base
            val file = File(context.dataDir, "shared_prefs/$key.xml")
            if (file.exists() || File(file.path + ".bak").exists()) {
                check(context.deleteSharedPreferences(key))
            }
        }
        val database = prefix + "SupKeyValStore"
        if (context.getDatabasePath(database).exists()) check(context.deleteDatabase(database))
        val keys = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
        val alias = prefix + "metis.local.security.biometric.v1"
        if (keys.containsAlias(alias)) keys.deleteEntry(alias)

        val suffix = prefix + "webview"
        for (dir in listOf(
            File(context.dataDir, "app_webview_$suffix"),
            File(context.cacheDir, "WebView_$suffix"),
            File(context.noBackupFilesDir, prefix + "wifi-hub-files"),
            File(context.noBackupFilesDir, prefix + "capture-inbox"),
        )) {
            if (dir.exists()) check(dir.deleteRecursively())
        }
        val widgets = context.getSharedPreferences("metis_widget_profiles", Context.MODE_PRIVATE)
        val widgetEdit = widgets.edit()
        for ((id, profile) in widgets.all) {
            if (profile == requested) widgetEdit.remove(id)
        }
        check(widgetEdit.commit())
        val settings = registry(context)
        val choices = JSONObject(settings.getString("wifiProfiles", "{}")!!)
        for (device in choices.keys()) {
            val selected = choices.getJSONArray(device)
            choices.put(device, JSONArray((0 until selected.length()).map { selected.getString(it) }
                .filterNot { it.equals(requested, true) }))
        }
        check(settings.edit().putString("wifiProfiles", choices.toString())
            .putString("names", JSONArray(names.filterNot { it == DEFAULT || it == requested }).toString())
            .commit())
    }

    fun status(context: Context): String = JSONObject().put("supported", supported)
        .put("active", active).put("profiles", JSONArray(profiles(context)))
        .put("wifiProfiles", JSONObject(registry(context).getString("wifiProfiles", "{}")!!)).toString()

    fun resolve(context: Context, requested: String): String {
        val candidate = requested.trim()
        require(supported && isValidProfileName(candidate))
        val names = profiles(context)
        val selected = names.firstOrNull { it.equals(candidate, ignoreCase = true) } ?: candidate
        val suffix = selected.replace(' ', '_').lowercase(java.util.Locale.ROOT)
        require(names.none { it != selected && it.replace(' ', '_').lowercase(java.util.Locale.ROOT) == suffix })
        return selected
    }

    @Synchronized
    fun selectForNextLaunch(context: Context, requested: String) {
        val selected = resolve(context, requested)
        if (selected == active) return
        val names = profiles(context)
        check(registry(context).edit().putString("active", selected)
            .putString("names", JSONArray((names + selected).distinct().filter { it != DEFAULT }).toString()).commit())
        switching = true
    }
}
