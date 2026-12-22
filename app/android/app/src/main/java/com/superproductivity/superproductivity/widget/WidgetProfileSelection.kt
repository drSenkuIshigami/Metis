package com.superproductivity.superproductivity.widget

import android.content.Context
import com.superproductivity.superproductivity.MetisProfileStorage

/** Widget IDs belong to the device launcher and therefore live outside a profile. */
internal object WidgetProfileSelection {
    private fun prefs(context: Context) = context.getSharedPreferences("metis_widget_profiles", Context.MODE_PRIVATE)

    fun selected(context: Context, id: Int): String? = prefs(context).getString(id.toString(), null)

    fun set(context: Context, id: Int, profile: String?) {
        val edit = prefs(context).edit()
        if (profile == null) edit.remove(id.toString()) else edit.putString(id.toString(), profile)
        edit.apply()
    }

    fun matchesActive(context: Context, id: Int): Boolean =
        selected(context, id)?.let { it == MetisProfileStorage.active } ?: true
}
