package com.superproductivity.superproductivity

import android.content.Context
import androidx.core.app.NotificationManagerCompat

internal object MetisNotificationPrivacy {
    private fun prefs(context: Context) = context.getSharedPreferences(MetisProfileStorage.name("metis_notification_privacy"), Context.MODE_PRIVATE)

    fun update(context: Context, mode: String, locked: Boolean) {
        require(mode in listOf("visible", "unlock", "silent"))
        check(prefs(context).edit().putString("mode", mode).putBoolean("locked", locked).commit())
        if (locked && mode != "visible") NotificationManagerCompat.from(context).cancelAll()
    }

    fun mode(context: Context): String = if (prefs(context).getBoolean("locked", false))
        prefs(context).getString("mode", "unlock") ?: "unlock" else "visible"
}
