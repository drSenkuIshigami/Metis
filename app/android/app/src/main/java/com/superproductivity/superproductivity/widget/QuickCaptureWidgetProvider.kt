package com.superproductivity.superproductivity.widget

import android.app.PendingIntent
import android.appwidget.AppWidgetManager
import android.appwidget.AppWidgetProvider
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.widget.RemoteViews
import com.superproductivity.superproductivity.CapacitorMainActivity
import com.superproductivity.superproductivity.MetisProfileStorage
import com.superproductivity.superproductivity.R

class QuickCaptureWidgetProvider : AppWidgetProvider() {
    override fun onUpdate(context: Context, manager: AppWidgetManager, ids: IntArray) {
        for (id in ids) render(context, manager, id)
    }

    override fun onDeleted(context: Context, appWidgetIds: IntArray) {
        for (id in appWidgetIds) {
            WidgetProfileSelection.set(context, id, null)
            WidgetConfigStore.delete(context, id)
        }
        super.onDeleted(context, appWidgetIds)
    }

    companion object {
        fun refreshAll(context: Context) {
            val manager = AppWidgetManager.getInstance(context)
            val ids = manager.getAppWidgetIds(ComponentName(context, QuickCaptureWidgetProvider::class.java))
            for (id in ids) render(context, manager, id)
        }

        private fun render(context: Context, manager: AppWidgetManager, id: Int) {
            val config = WidgetConfigStore.load(context, id)
            val palette = WidgetThemePalette.resolve(context, config)
            val views = RemoteViews(context.packageName, R.layout.widget_quick_capture)
            views.setInt(R.id.quick_capture_bg, "setColorFilter", palette.backgroundRgb)
            views.setInt(R.id.quick_capture_bg, "setImageAlpha", palette.backgroundAlpha)
            views.setInt(R.id.quick_capture_icon, "setColorFilter", palette.accent)
            views.setTextColor(R.id.quick_capture_heading, palette.ink)
            views.setTextColor(R.id.quick_capture_status, palette.inkMuted)

            val inactive = !WidgetProfileSelection.matchesActive(context, id)
            val hidden = WidgetPrivacy.isHidden(context) || inactive
            views.setTextViewText(
                R.id.quick_capture_status,
                context.getString(
                    if (inactive) R.string.widget_inactive_profile
                    else if (hidden) R.string.widget_private
                    else R.string.quick_capture_hint
                ),
            )
            for ((viewId, note) in listOf(R.id.quick_capture_task to false, R.id.quick_capture_note to true)) {
                val intent = if (hidden) {
                    Intent(context, CapacitorMainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP)
                } else {
                    Intent(context, QuickAddActivity::class.java).apply {
                        putExtra(QuickAddActivity.EXTRA_NOTE, note)
                        putExtra(QuickAddActivity.EXTRA_WIDGET_ID, id)
                        putExtra("METIS_PROFILE", MetisProfileStorage.active)
                    }
                }
                intent.action = if (note) "metis.widget.CAPTURE_NOTE" else "metis.widget.CAPTURE_TASK"
                intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                val pending = PendingIntent.getActivity(
                    context,
                    id,
                    intent,
                    PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
                )
                views.setOnClickPendingIntent(viewId, pending)
            }
            manager.updateAppWidget(id, views)
        }
    }
}
