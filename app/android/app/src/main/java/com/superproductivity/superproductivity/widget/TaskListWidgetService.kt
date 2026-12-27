package com.superproductivity.superproductivity.widget

import android.appwidget.AppWidgetManager
import android.content.Context
import android.content.Intent
import android.graphics.Color
import android.graphics.Paint
import android.util.Log
import android.util.TypedValue
import android.view.View
import android.widget.RemoteViews
import android.widget.RemoteViewsService
import com.superproductivity.superproductivity.App
import com.superproductivity.superproductivity.R

class TaskListWidgetService : RemoteViewsService() {
    override fun onGetViewFactory(intent: Intent): RemoteViewsFactory {
        return TaskListRemoteViewsFactory(
            applicationContext,
            intent.getIntExtra(
                AppWidgetManager.EXTRA_APPWIDGET_ID,
                AppWidgetManager.INVALID_APPWIDGET_ID
            )
        )
    }
}

private class TaskListRemoteViewsFactory(
    private val context: Context,
    private val appWidgetId: Int
) : RemoteViewsService.RemoteViewsFactory {

    private var tasks: List<WidgetTask> = emptyList()
    private var config: WidgetConfig = WidgetConfig()
    private var projectIdToOpen: String? = null
    private var snapshotDayStr: String? = null

    override fun onCreate() {}

    override fun onDataSetChanged() {
        projectIdToOpen = null
        snapshotDayStr = null
        if (WidgetPrivacy.isHidden(context) || !WidgetProfileSelection.matchesActive(context, appWidgetId)) {
            tasks = emptyList()
            return
        }
        config = WidgetConfigStore.load(context, appWidgetId)
        val snapshot = try {
            val json = (context.applicationContext as App).keyValStore
                .get(WidgetData.KEYVAL_KEY, "{}")
            snapshotDayStr = WidgetData.parseMeta(json, System.currentTimeMillis()).dayStr
            if (config.sourceType == WidgetSourceType.PROJECT) {
                projectIdToOpen = config.sourceId?.takeIf {
                    WidgetData.projectTitle(json, it) != null
                }
            }
            WidgetData.parseForConfig(
                json = json,
                pendingDoneTargets = WidgetDoneQueue.peek(context),
                config = config,
                doneTapTimes = WidgetDoneQueue.peekDoneTapTimes(context)
            )
        } catch (e: Exception) {
            Log.e(TAG, "Failed to parse widget data", e)
            emptyList()
        }
        tasks = try {
            if (config.sourceType == WidgetSourceType.TODAY || config.sourceType == WidgetSourceType.PROJECT) {
                WidgetData.withPendingCaptures(
                    snapshot,
                    CaptureInbox.forContext(context).pendingJson(),
                    projectIdToOpen
                )
            } else {
                snapshot
            }
        } catch (e: Exception) {
            Log.e(TAG, "Failed to read pending quick adds", e)
            snapshot
        }.take(MAX_TASKS)
    }

    override fun onDestroy() {
        tasks = emptyList()
    }

    override fun getCount(): Int =
        if (WidgetPrivacy.isHidden(context) || !WidgetProfileSelection.matchesActive(context, appWidgetId)) 0
        else tasks.size

    override fun getViewAt(position: Int): RemoteViews {
        val rv = RemoteViews(context.packageName, R.layout.widget_task_row)

        if (WidgetPrivacy.isHidden(context) || !WidgetProfileSelection.matchesActive(context, appWidgetId) || position >= tasks.size) {
            return rv
        }

        val task = tasks[position]
        val palette = WidgetThemePalette.resolve(context, config)

        rv.setTextViewText(R.id.widget_task_title, task.title)
        rv.setTextViewTextSize(R.id.widget_task_title, TypedValue.COMPLEX_UNIT_SP, config.fontSize.sp)
        rv.setTextColor(
            R.id.widget_task_title,
            if (task.isDone) palette.inkMuted else palette.ink
        )
        val paintFlags = if (task.isDone) {
            Paint.ANTI_ALIAS_FLAG or Paint.STRIKE_THRU_TEXT_FLAG
        } else {
            Paint.ANTI_ALIAS_FLAG
        }
        rv.setInt(R.id.widget_task_title, "setPaintFlags", paintFlags)

        rv.setImageViewResource(
            R.id.widget_done_checkbox,
            if (task.isDone) R.drawable.ic_widget_check_done else R.drawable.ic_widget_check_outline
        )
        val checkTint = when {
            task.isDone -> palette.accent
            task.priority == 3 -> Color.parseColor("#EF4444")
            task.priority == 2 -> Color.parseColor("#F59E0B")
            task.priority == 1 -> Color.parseColor("#3B82F6")
            else -> palette.inkMuted
        }
        rv.setInt(R.id.widget_done_checkbox, "setColorFilter", checkTint)

        val dueBadge = WidgetData.formatDueBadge(task, snapshotDayStr)
        if (dueBadge != null) {
            rv.setViewVisibility(R.id.widget_task_due, View.VISIBLE)
            rv.setTextViewText(R.id.widget_task_due, dueBadge)
            rv.setTextColor(
                R.id.widget_task_due,
                if (task.isOverdue) Color.parseColor("#EF4444") else palette.inkMuted
            )
        } else {
            rv.setViewVisibility(R.id.widget_task_due, View.GONE)
        }

        val dotColor = task.projectColor?.let {
            try { Color.parseColor(it) } catch (_: Exception) { null }
        }
        if (dotColor != null) {
            rv.setViewVisibility(R.id.widget_project_dot, View.VISIBLE)
            rv.setInt(R.id.widget_project_dot, "setColorFilter", dotColor)
        } else {
            rv.setViewVisibility(R.id.widget_project_dot, View.GONE)
        }

        val openList = Intent().apply {
            putExtra(TaskListWidgetProvider.EXTRA_OPEN_APP, true)
            projectIdToOpen?.let {
                putExtra(TaskListWidgetProvider.EXTRA_OPEN_PROJECT_ID, it)
            }
        }

        if (config.showTrackingButton && !task.isDone && !task.isPending) {
            rv.setViewVisibility(R.id.widget_task_track, View.VISIBLE)
            rv.setImageViewResource(
                R.id.widget_task_track,
                if (task.isRunning) R.drawable.ic_pause else R.drawable.ic_stat_play
            )
            rv.setInt(
                R.id.widget_task_track,
                "setColorFilter",
                if (task.isRunning) palette.accent else palette.inkMuted
            )
            val trackIntent = if (task.isRunning) {
                Intent().putExtra(TaskListWidgetProvider.EXTRA_PAUSE_TRACKING, true)
            } else {
                Intent(openList).putExtra(TaskListWidgetProvider.EXTRA_OPEN_TASK_ID, task.id)
            }
            rv.setOnClickFillInIntent(R.id.widget_task_track, trackIntent)
        } else {
            rv.setViewVisibility(R.id.widget_task_track, View.GONE)
        }

        val action = WidgetData.checkboxActionFor(task)
        rv.setOnClickFillInIntent(
            R.id.widget_done_checkbox,
            when (action) {
                WidgetCheckboxAction.OPEN_APP -> openList
                WidgetCheckboxAction.MARK_DONE, WidgetCheckboxAction.MARK_UNDONE ->
                    Intent()
                        .putExtra(TaskListWidgetProvider.EXTRA_TASK_ID, task.id)
                        .putExtra(
                            TaskListWidgetProvider.EXTRA_SET_DONE,
                            action == WidgetCheckboxAction.MARK_DONE
                        )
            }
        )
        rv.setContentDescription(
            R.id.widget_done_checkbox,
            context.getString(
                when (action) {
                    WidgetCheckboxAction.MARK_DONE -> R.string.widget_task_mark_done
                    WidgetCheckboxAction.MARK_UNDONE -> R.string.widget_task_mark_undone
                    WidgetCheckboxAction.OPEN_APP -> R.string.widget_task_open_pending
                },
                task.title
            )
        )
        rv.setOnClickFillInIntent(R.id.widget_task_row, openList)

        return rv
    }

    override fun getLoadingView(): RemoteViews? = null
    override fun getViewTypeCount(): Int = 1
    override fun getItemId(position: Int): Long = position.toLong()
    override fun hasStableIds(): Boolean = false

    companion object {
        private const val TAG = "TaskListWidget"
        private const val MAX_TASKS = 20
    }
}
