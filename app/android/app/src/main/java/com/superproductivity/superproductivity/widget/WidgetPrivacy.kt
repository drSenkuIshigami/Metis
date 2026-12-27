package com.superproductivity.superproductivity.widget

import com.superproductivity.superproductivity.MetisProfileStorage
import android.content.Context
import com.superproductivity.superproductivity.App
import com.superproductivity.superproductivity.MetisCaptureProtection

/** Home screen content is outside Metis's authentication and secure window. */
internal object WidgetPrivacy {
    private const val PREFS = "metis_widget_privacy"
    private const val PROTECTED = "local_protection"

    fun isProtected(context: Context): Boolean =
        context.getSharedPreferences(MetisProfileStorage.name(PREFS), Context.MODE_PRIVATE).getBoolean(PROTECTED, true)

    fun isHidden(context: Context): Boolean =
        MetisProfileStorage.switching || isProtected(context) || MetisCaptureProtection.isEnabled()

    @Synchronized
    fun setProtected(context: Context, enabled: Boolean) {
        val prefs = context.getSharedPreferences(MetisProfileStorage.name(PREFS), Context.MODE_PRIVATE)
        check(prefs.edit().putBoolean(PROTECTED, enabled).commit())
        if (enabled) {
            (context.applicationContext as App).keyValStore.set(WidgetData.KEYVAL_KEY, null)
        }
    }

    @Synchronized
    fun saveSnapshot(context: Context, value: String) {
        if (!MetisProfileStorage.switching && !isProtected(context)) {
            (context.applicationContext as App).keyValStore.set(WidgetData.KEYVAL_KEY, value)
        }
    }

    fun refresh(context: Context) {
        TaskListWidgetProvider.refreshAll(context)
        QuickCaptureWidgetProvider.refreshAll(context)
        FocusTimerWidgetProvider.refreshAll(context)
    }
}
