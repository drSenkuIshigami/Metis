package com.superproductivity.superproductivity

import android.content.Context
import android.content.Intent
import android.app.PendingIntent
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat

internal object MetisNotificationPrivacy {
    @Volatile private var foreground = false
    private fun prefs(context: Context) = context.getSharedPreferences(MetisProfileStorage.name("metis_notification_privacy"), Context.MODE_PRIVATE)

    fun update(context: Context, mode: String, locked: Boolean) {
        require(mode in listOf("visible", "unlock", "silent"))
        check(prefs(context).edit().putString("mode", mode).putBoolean("locked", locked).commit())
        if (locked && mode != "visible") NotificationManagerCompat.from(context).cancelAll()
    }

    fun setForeground(context: Context, active: Boolean) {
        foreground = active
        if (!active && mode(context) != "visible") NotificationManagerCompat.from(context).cancelAll()
    }

    fun mode(context: Context): String = if (prefs(context).getBoolean("locked", false) ||
        (!foreground && com.superproductivity.superproductivity.widget.WidgetPrivacy.isProtected(context)))
        prefs(context).getString("mode", "unlock") ?: "unlock" else "visible"

    /** Return true if the normal notification must not be posted. */
    fun handlePrivate(context: Context, id: Int, channel: String): Boolean {
        val mode = mode(context)
        if (mode == "visible") return false
        if (mode == "unlock") {
            val intent = Intent(context, CapacitorMainActivity::class.java).apply {
                flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
            }
            val open = PendingIntent.getActivity(context, id, intent,
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
            val notification = NotificationCompat.Builder(context, channel)
                .setSmallIcon(R.drawable.ic_stat_sp).setContentTitle("Metis")
                .setContentText("Unlock Metis to view your notification")
                .setContentIntent(open).setAutoCancel(true)
                .setVisibility(NotificationCompat.VISIBILITY_PRIVATE).build()
            try { NotificationManagerCompat.from(context).notify(id, notification) }
            catch (_: SecurityException) { /* Notification permission is unavailable. */ }
        }
        return true
    }
}
