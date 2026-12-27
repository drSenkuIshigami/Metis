package com.superproductivity.superproductivity.widget

import android.app.AlertDialog
import android.appwidget.AppWidgetManager
import android.content.ComponentName
import android.content.Intent
import android.os.Build
import android.os.Bundle
import android.widget.ArrayAdapter
import android.widget.Button
import android.widget.CheckBox
import android.widget.SeekBar
import android.widget.Spinner
import android.widget.TextView
import androidx.appcompat.app.AppCompatActivity
import com.superproductivity.superproductivity.App
import com.superproductivity.superproductivity.MetisProfileStorage
import com.superproductivity.superproductivity.R

/**
 * TickTick-style per-widget configuration screen for the task-list widget
 * (source, hide completed, sort order, font size, theme, opacity, quick track).
 * Quick Capture widgets keep the compact profile picker dialog.
 */
class TaskListWidgetConfigureActivity : AppCompatActivity() {
    private var dialog: AlertDialog? = null

    private data class SourceOption(val type: WidgetSourceType, val id: String?, val label: String)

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

        if (captureWidget) {
            showQuickCaptureProfilePicker(appWidgetId)
            return
        }

        setContentView(R.layout.activity_widget_configure)
        setupTaskListConfig(appWidgetId)
    }

    private fun showQuickCaptureProfilePicker(appWidgetId: Int) {
        val profiles = listOf<String?>(null) + MetisProfileStorage.profiles(this)
        val selected = WidgetProfileSelection.selected(this, appWidgetId)
        dialog = AlertDialog.Builder(this)
            .setTitle(R.string.widget_choose_profile)
            .setSingleChoiceItems(
                profiles.map { it ?: getString(R.string.widget_follow_profile) }.toTypedArray(),
                profiles.indexOf(selected).coerceAtLeast(0)
            ) { chooser, which ->
                chooser.dismiss()
                completeConfiguration(appWidgetId, profiles[which])
            }
            .setOnCancelListener { finish() }
            .show()
    }

    private fun setupTaskListConfig(appWidgetId: Int) {
        val current = WidgetConfigStore.load(this, appWidgetId)
        val profiles = listOf<String?>(null) + MetisProfileStorage.profiles(this)
        val selectedProfile = WidgetProfileSelection.selected(this, appWidgetId)

        val profileSpinner = findViewById<Spinner>(R.id.cfg_profile_spinner)
        profileSpinner.adapter = ArrayAdapter(
            this,
            android.R.layout.simple_spinner_dropdown_item,
            profiles.map { it ?: getString(R.string.widget_follow_profile) },
        )
        profileSpinner.setSelection(profiles.indexOf(selectedProfile).coerceAtLeast(0))

        val blob = try {
            if (WidgetPrivacy.isHidden(this)) "{}"
            else (applicationContext as App).keyValStore.get(WidgetData.KEYVAL_KEY, "{}")
        } catch (_: Exception) {
            "{}"
        }
        val projects = try { WidgetData.parseProjects(blob) } catch (_: Exception) { emptyList() }
        val tags = try { WidgetData.parseTags(blob) } catch (_: Exception) { emptyList() }

        val sources = buildList {
            add(SourceOption(WidgetSourceType.TODAY, null, getString(R.string.widget_header_title)))
            add(SourceOption(WidgetSourceType.OVERDUE, null, getString(R.string.widget_source_overdue)))
            add(SourceOption(WidgetSourceType.ALL, null, getString(R.string.widget_source_all)))
            projects.forEach { add(SourceOption(WidgetSourceType.PROJECT, it.id, "Project: ${it.title}")) }
            tags.forEach { add(SourceOption(WidgetSourceType.TAG, it.id, "Tag: ${it.title}")) }
        }
        val sourceSpinner = findViewById<Spinner>(R.id.cfg_source_spinner)
        sourceSpinner.adapter = ArrayAdapter(
            this,
            android.R.layout.simple_spinner_dropdown_item,
            sources.map { it.label },
        )
        val selectedSourceIdx = sources.indexOfFirst {
            it.type == current.sourceType && it.id == current.sourceId
        }.coerceAtLeast(0)
        sourceSpinner.setSelection(selectedSourceIdx)

        val hideDoneBox = findViewById<CheckBox>(R.id.cfg_hide_done).apply {
            isChecked = current.hideDone
        }
        val showTrackBox = findViewById<CheckBox>(R.id.cfg_show_track).apply {
            isChecked = current.showTrackingButton
        }

        val sortOptions = listOf(
            WidgetSortOrder.DEFAULT to getString(R.string.widget_sort_default),
            WidgetSortOrder.DUE to getString(R.string.widget_sort_due),
            WidgetSortOrder.PRIORITY to getString(R.string.widget_sort_priority),
            WidgetSortOrder.TITLE to getString(R.string.widget_sort_title),
        )
        val sortSpinner = findViewById<Spinner>(R.id.cfg_sort_spinner)
        sortSpinner.adapter = ArrayAdapter(
            this,
            android.R.layout.simple_spinner_dropdown_item,
            sortOptions.map { it.second },
        )
        sortSpinner.setSelection(sortOptions.indexOfFirst { it.first == current.sortOrder }.coerceAtLeast(0))

        val fontOptions = listOf(
            WidgetFontSize.SMALL to getString(R.string.widget_font_small),
            WidgetFontSize.NORMAL to getString(R.string.widget_font_normal),
            WidgetFontSize.LARGE to getString(R.string.widget_font_large),
        )
        val fontSpinner = findViewById<Spinner>(R.id.cfg_font_spinner)
        fontSpinner.adapter = ArrayAdapter(
            this,
            android.R.layout.simple_spinner_dropdown_item,
            fontOptions.map { it.second },
        )
        fontSpinner.setSelection(fontOptions.indexOfFirst { it.first == current.fontSize }.coerceAtLeast(0))

        val themeOptions = buildList {
            add(WidgetThemeMode.SYSTEM to getString(R.string.widget_theme_system))
            add(WidgetThemeMode.LIGHT to getString(R.string.widget_theme_light))
            add(WidgetThemeMode.DARK to getString(R.string.widget_theme_dark))
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                add(WidgetThemeMode.DYNAMIC to getString(R.string.widget_theme_dynamic))
            }
        }
        val themeSpinner = findViewById<Spinner>(R.id.cfg_theme_spinner)
        themeSpinner.adapter = ArrayAdapter(
            this,
            android.R.layout.simple_spinner_dropdown_item,
            themeOptions.map { it.second },
        )
        themeSpinner.setSelection(themeOptions.indexOfFirst { it.first == current.theme }.coerceAtLeast(0))

        val opacityLabel = findViewById<TextView>(R.id.cfg_opacity_label)
        val opacitySeek = findViewById<SeekBar>(R.id.cfg_opacity_seek)
        opacitySeek.max = WidgetConfig.MAX_OPACITY - WidgetConfig.MIN_OPACITY
        opacitySeek.progress = current.opacity - WidgetConfig.MIN_OPACITY
        val updateOpacityLabel = { pct: Int ->
            opacityLabel.text = getString(R.string.widget_cfg_opacity_pct, pct)
        }
        updateOpacityLabel(current.opacity)
        opacitySeek.setOnSeekBarChangeListener(object : SeekBar.OnSeekBarChangeListener {
            override fun onProgressChanged(seekBar: SeekBar?, progress: Int, fromUser: Boolean) {
                updateOpacityLabel(progress + WidgetConfig.MIN_OPACITY)
            }
            override fun onStartTrackingTouch(seekBar: SeekBar?) {}
            override fun onStopTrackingTouch(seekBar: SeekBar?) {}
        })

        findViewById<Button>(R.id.cfg_cancel).setOnClickListener { finish() }
        findViewById<Button>(R.id.cfg_save).setOnClickListener {
            val chosenProfile = profiles[profileSpinner.selectedItemPosition.coerceIn(0, profiles.lastIndex)]
            val chosenSource = sources[sourceSpinner.selectedItemPosition.coerceIn(0, sources.lastIndex)]
            val config = WidgetConfig(
                sourceType = chosenSource.type,
                sourceId = chosenSource.id,
                hideDone = hideDoneBox.isChecked,
                sortOrder = sortOptions[sortSpinner.selectedItemPosition.coerceIn(0, sortOptions.lastIndex)].first,
                fontSize = fontOptions[fontSpinner.selectedItemPosition.coerceIn(0, fontOptions.lastIndex)].first,
                opacity = opacitySeek.progress + WidgetConfig.MIN_OPACITY,
                theme = themeOptions[themeSpinner.selectedItemPosition.coerceIn(0, themeOptions.lastIndex)].first,
                showTrackingButton = showTrackBox.isChecked,
            )
            WidgetConfigStore.save(this, appWidgetId, config)
            completeConfiguration(appWidgetId, chosenProfile)
        }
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
