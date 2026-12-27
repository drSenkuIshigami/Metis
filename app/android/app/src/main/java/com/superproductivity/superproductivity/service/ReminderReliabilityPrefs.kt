package com.superproductivity.superproductivity.service

import android.content.Context
import android.content.SharedPreferences

/**
 * Device-level reliability preferences (sticky reminders, snooze preset,
 * opt-in background LAN relay service). Intentionally not profile-scoped
 * because OS notification behavior and foreground-service policy apply to
 * the installed app as a whole.
 */
object ReminderReliabilityPrefs {
    private const val PREFS_NAME = "metis_reminder_reliability"
    private const val KEY_STICKY_REMINDERS = "sticky_reminders_enabled"
    private const val KEY_MIDDLE_SNOOZE_MINUTES = "middle_snooze_minutes"
    private const val KEY_KEEP_WIFI_RELAY_ALIVE = "keep_wifi_relay_alive"

    const val SNOOZE_10M = 10
    const val SNOOZE_30M = 30

    private fun prefs(context: Context): SharedPreferences =
        context.applicationContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)

    fun isStickyRemindersEnabled(context: Context): Boolean =
        prefs(context).getBoolean(KEY_STICKY_REMINDERS, false)

    fun setStickyRemindersEnabled(context: Context, enabled: Boolean) {
        prefs(context).edit().putBoolean(KEY_STICKY_REMINDERS, enabled).apply()
    }

    fun getMiddleSnoozeMinutes(context: Context): Int =
        if (prefs(context).getInt(KEY_MIDDLE_SNOOZE_MINUTES, SNOOZE_10M) == SNOOZE_30M) {
            SNOOZE_30M
        } else {
            SNOOZE_10M
        }

    fun setMiddleSnoozeMinutes(context: Context, minutes: Int) {
        val normalized = if (minutes == SNOOZE_30M) SNOOZE_30M else SNOOZE_10M
        prefs(context).edit().putInt(KEY_MIDDLE_SNOOZE_MINUTES, normalized).apply()
    }

    /** Opt-in: defaults to false so no foreground service runs unless requested. */
    fun isKeepWifiRelayAlive(context: Context): Boolean =
        prefs(context).getBoolean(KEY_KEEP_WIFI_RELAY_ALIVE, false)

    fun setKeepWifiRelayAlive(context: Context, enabled: Boolean) {
        prefs(context).edit().putBoolean(KEY_KEEP_WIFI_RELAY_ALIVE, enabled).apply()
    }
}
