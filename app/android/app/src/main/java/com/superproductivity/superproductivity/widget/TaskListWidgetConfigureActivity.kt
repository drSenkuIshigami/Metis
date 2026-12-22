package com.superproductivity.superproductivity.widget

import android.app.AlertDialog
import android.appwidget.AppWidgetManager
import android.content.ComponentName
import android.content.Intent
import android.os.Bundle
import androidx.appcompat.app.AppCompatActivity
import com.superproductivity.superproductivity.App
import com.superproductivity.superproductivity.MetisProfileStorage
import com.superproductivity.superproductivity.R

/** Minimal per-instance source picker for the Android home-screen task widget. */
class TaskListWidgetConfigureActivity : AppCompatActivity() {
    private var dialog: AlertDialog? = null

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setResult(RESULT_CANCELED)

        val appWidgetId = intent.getIntExtra(
            AppWidgetManager.EXTRA_APPWIDGET_ID,
            AppWidgetManager.INVALID_APPWIDGET_ID
        )
        val appWidgetManager = AppWidgetManager.getInstance(this)
        val provider = appWidgetManager.getAppWidgetInfo(appWidgetId)?.provider
        val taskWidget = provider == ComponentName(this, TaskListWidgetProvider::class.java)
        val captureWidget = provider == ComponentName(this, QuickCaptureWidgetProvider::class.java)
        if (appWidgetId == AppWidgetManager.INVALID_APPWIDGET_ID || (!taskWidget && !captureWidget)) {
            finish()
            return
        }

        val profiles = listOf<String?>(null) + MetisProfileStorage.profiles(this)
        val selected = WidgetProfileSelection.selected(this, appWidgetId)
        dialog = AlertDialog.Builder(this)
            .setTitle(R.string.widget_choose_profile)
            .setSingleChoiceItems(profiles.map { it ?: getString(R.string.widget_follow_profile) }.toTypedArray(),
                profiles.indexOf(selected).coerceAtLeast(0)) { chooser, which ->
                chooser.dismiss()
                val profile = profiles[which]
                if (taskWidget && (profile == null || profile == MetisProfileStorage.active)) {
                    chooseProject(appWidgetId, profile)
                } else {
                    completeConfiguration(appWidgetId, profile)
                }
            }
            .setOnCancelListener { finish() }
            .show()
    }

    private fun chooseProject(appWidgetId: Int, profile: String?) {
        val projects = try {
            if (WidgetPrivacy.isHidden(this)) emptyList() else WidgetData.parseProjects(
                (applicationContext as App).keyValStore.get(WidgetData.KEYVAL_KEY, "{}")
            )
        } catch (_: Exception) {
            emptyList()
        }
        val selectedProjectId = TaskListWidgetProvider.selectedProjectId(this, appWidgetId)
        val labels = listOf(getString(R.string.widget_header_title)) + projects.map { it.title }
        val checkedItem = projects.indexOfFirst { it.id == selectedProjectId }.let {
            if (it < 0) 0 else it + 1
        }

        dialog = AlertDialog.Builder(this)
            .setTitle(R.string.widget_configure_title)
            .setSingleChoiceItems(labels.toTypedArray(), checkedItem) { _, which ->
                TaskListWidgetProvider.setSelectedProjectId(
                    this,
                    appWidgetId,
                    projects.getOrNull(which - 1)?.id
                )
                completeConfiguration(appWidgetId, profile)
            }
            .setOnCancelListener { finish() }
            .show()
    }

    private fun completeConfiguration(appWidgetId: Int, profile: String?) {
        WidgetProfileSelection.set(this, appWidgetId, profile)
        WidgetPrivacy.refresh(this)
        setResult(RESULT_OK, Intent().putExtra(AppWidgetManager.EXTRA_APPWIDGET_ID, appWidgetId))
        finish()
    }

    override fun onDestroy() {
        dialog?.dismiss()
        dialog = null
        super.onDestroy()
    }
}
