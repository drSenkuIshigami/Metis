package com.superproductivity.superproductivity.widget

import android.app.PendingIntent
import android.appwidget.AppWidgetManager
import android.appwidget.AppWidgetProvider
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.view.View
import android.widget.RemoteViews
import com.superproductivity.superproductivity.App
import com.superproductivity.superproductivity.CapacitorMainActivity
import com.superproductivity.superproductivity.MetisProfileStorage
import com.superproductivity.superproductivity.R
import com.superproductivity.superproductivity.receiver.NotificationActionReceiver
import com.superproductivity.superproductivity.service.TrackingForegroundService

/**
 * Compact home-screen widget displaying the currently tracked task with one-tap
 * Pause, Done, and Quick Add controls (reusing the native tracking action queue).
 */
class FocusTimerWidgetProvider : AppWidgetProvider() {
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
            val ids = manager.getAppWidgetIds(ComponentName(context, FocusTimerWidgetProvider::class.java))
            if (ids.isEmpty()) return
            for (id in ids) render(context, manager, id)
        }

        private fun render(context: Context, manager: AppWidgetManager, id: Int) {
            val config = WidgetConfigStore.load(context, id)
            val palette = WidgetThemePalette.resolve(context, config)
            val views = RemoteViews(context.packageName, R.layout.widget_focus_timer)

            views.setInt(R.id.focus_widget_bg, "setColorFilter", palette.backgroundRgb)
            views.setInt(R.id.focus_widget_bg, "setImageAlpha", palette.backgroundAlpha)
            views.setTextColor(R.id.focus_widget_title, palette.ink)
            views.setTextColor(R.id.focus_widget_status, palette.inkMuted)
            views.setInt(R.id.focus_widget_add, "setColorFilter", palette.ink)
            views.setInt(R.id.focus_widget_pause, "setColorFilter", palette.ink)
            views.setInt(R.id.focus_widget_done, "setColorFilter", palette.accent)

            val inactive = !WidgetProfileSelection.matchesActive(context, id)
            val hidden = WidgetPrivacy.isHidden(context) || inactive

            val openAppIntent = Intent(context, CapacitorMainActivity::class.java).apply {
                flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
            }
            val openAppPending = PendingIntent.getActivity(
                context,
                id xor 0x51000000,
                openAppIntent,
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
            )
            views.setOnClickPendingIntent(R.id.focus_widget_info, openAppPending)
            views.setOnClickPendingIntent(R.id.focus_widget_icon, openAppPending)

            if (hidden) {
                views.setInt(R.id.focus_widget_icon, "setColorFilter", palette.inkMuted)
                views.setTextViewText(R.id.focus_widget_title, context.getString(R.string.widget_focus_title))
                views.setTextViewText(
                    R.id.focus_widget_status,
                    context.getString(
                        if (inactive) R.string.widget_inactive_profile else R.string.widget_private
                    ),
                )
                views.setViewVisibility(R.id.focus_widget_pause, View.GONE)
                views.setViewVisibility(R.id.focus_widget_done, View.GONE)
                views.setOnClickPendingIntent(R.id.focus_widget_add, openAppPending)
                manager.updateAppWidget(id, views)
                return
            }

            val currentTask = try {
                val json = (context.applicationContext as App).keyValStore.get(WidgetData.KEYVAL_KEY, "{}")
                WidgetData.parseCurrentTask(json, System.currentTimeMillis())
            } catch (_: Exception) {
                null
            }

            val quickAddIntent = Intent(context, QuickAddActivity::class.java).apply {
                flags = Intent.FLAG_ACTIVITY_NEW_TASK
                putExtra(QuickAddActivity.EXTRA_WIDGET_ID, id)
                putExtra("METIS_PROFILE", MetisProfileStorage.active)
            }
            views.setOnClickPendingIntent(
                R.id.focus_widget_add,
                PendingIntent.getActivity(
                    context,
                    id xor 0x52000000,
                    quickAddIntent,
                    PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
                ),
            )

            if (currentTask != null) {
                views.setInt(R.id.focus_widget_icon, "setColorFilter", 0xFF10B981.toInt())
                views.setTextViewText(R.id.focus_widget_title, currentTask.title)
                views.setTextViewText(
                    R.id.focus_widget_status,
                    if (currentTask.deviceLabel.isNotBlank()) {
                        context.getString(R.string.widget_tracking_device, currentTask.deviceLabel)
                    } else {
                        context.getString(R.string.widget_focus_active_sub)
                    },
                )

                val controls = if (currentTask.isLocal) View.VISIBLE else View.GONE
                views.setViewVisibility(R.id.focus_widget_pause, controls)
                views.setViewVisibility(R.id.focus_widget_done, controls)
                views.setOnClickPendingIntent(
                    R.id.focus_widget_pause,
                    NotificationActionReceiver.pendingIntent(
                        context,
                        TrackingForegroundService.ACTION_PAUSE,
                        id xor 0x53000000,
                    ),
                )
                views.setOnClickPendingIntent(
                    R.id.focus_widget_done,
                    NotificationActionReceiver.pendingIntent(
                        context,
                        TrackingForegroundService.ACTION_DONE,
                        id xor 0x54000000,
                    ),
                )
            } else {
                views.setInt(R.id.focus_widget_icon, "setColorFilter", palette.accent)
                views.setTextViewText(R.id.focus_widget_title, context.getString(R.string.widget_focus_idle))
                views.setTextViewText(R.id.focus_widget_status, context.getString(R.string.widget_focus_tap_to_open))
                views.setViewVisibility(R.id.focus_widget_pause, View.GONE)
                views.setViewVisibility(R.id.focus_widget_done, View.GONE)
            }

            manager.updateAppWidget(id, views)
        }
    }
}
