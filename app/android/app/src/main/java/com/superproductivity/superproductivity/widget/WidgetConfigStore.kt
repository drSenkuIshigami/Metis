package com.superproductivity.superproductivity.widget

import android.content.Context
import android.content.SharedPreferences

enum class WidgetSourceType(val key: String) {
    TODAY("today"),
    OVERDUE("overdue"),
    PROJECT("project"),
    TAG("tag"),
    ALL("all");

    companion object {
        fun fromKey(raw: String?): WidgetSourceType =
            entries.firstOrNull { it.key == raw } ?: TODAY
    }
}

enum class WidgetSortOrder(val key: String) {
    DEFAULT("default"),
    DUE("due"),
    PRIORITY("priority"),
    TITLE("title");

    companion object {
        fun fromKey(raw: String?): WidgetSortOrder =
            entries.firstOrNull { it.key == raw } ?: DEFAULT
    }
}

enum class WidgetFontSize(val key: String, val sp: Float) {
    SMALL("small", 13f),
    NORMAL("normal", 15f),
    LARGE("large", 17f);

    companion object {
        fun fromKey(raw: String?): WidgetFontSize =
            entries.firstOrNull { it.key == raw } ?: NORMAL
    }
}

enum class WidgetThemeMode(val key: String) {
    SYSTEM("system"),
    LIGHT("light"),
    DARK("dark"),
    DYNAMIC("dynamic");

    companion object {
        fun fromKey(raw: String?): WidgetThemeMode =
            entries.firstOrNull { it.key == raw } ?: SYSTEM
    }
}

data class WidgetConfig(
    val sourceType: WidgetSourceType = WidgetSourceType.TODAY,
    val sourceId: String? = null,
    val hideDone: Boolean = false,
    val sortOrder: WidgetSortOrder = WidgetSortOrder.DEFAULT,
    val fontSize: WidgetFontSize = WidgetFontSize.NORMAL,
    val opacity: Int = DEFAULT_OPACITY,
    val theme: WidgetThemeMode = WidgetThemeMode.SYSTEM,
    val showTrackingButton: Boolean = true,
) {
    companion object {
        const val MIN_OPACITY = 20
        const val MAX_OPACITY = 100
        const val DEFAULT_OPACITY = 96

        fun clampOpacity(value: Int): Int = value.coerceIn(MIN_OPACITY, MAX_OPACITY)

        fun alphaForOpacity(opacity: Int): Int =
            ((clampOpacity(opacity) / 100f) * 255f).toInt().coerceIn(0, 255)
    }
}

/**
 * Per-widget appearance and filtering config inspired by TickTick's Android
 * widgets (source, hide completed, sort order, font size, opacity, theme).
 */
object WidgetConfigStore {
    private const val PREFS_NAME = "metis_widget_config"

    private fun prefs(context: Context): SharedPreferences =
        context.applicationContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)

    private fun key(widgetId: Int, field: String): String = "w_${widgetId}_$field"

    fun load(context: Context, widgetId: Int): WidgetConfig {
        val p = prefs(context)
        val hasSavedSource = p.contains(key(widgetId, "source_type"))
        if (!hasSavedSource) {
            val legacyProjectId = TaskListWidgetProvider.selectedProjectId(context, widgetId)
            return if (legacyProjectId != null) {
                WidgetConfig(
                    sourceType = WidgetSourceType.PROJECT,
                    sourceId = legacyProjectId,
                    hideDone = true,
                )
            } else {
                WidgetConfig()
            }
        }
        return WidgetConfig(
            sourceType = WidgetSourceType.fromKey(p.getString(key(widgetId, "source_type"), null)),
            sourceId = p.getString(key(widgetId, "source_id"), null),
            hideDone = p.getBoolean(key(widgetId, "hide_done"), false),
            sortOrder = WidgetSortOrder.fromKey(p.getString(key(widgetId, "sort_order"), null)),
            fontSize = WidgetFontSize.fromKey(p.getString(key(widgetId, "font_size"), null)),
            opacity = WidgetConfig.clampOpacity(
                p.getInt(key(widgetId, "opacity"), WidgetConfig.DEFAULT_OPACITY)
            ),
            theme = WidgetThemeMode.fromKey(p.getString(key(widgetId, "theme"), null)),
            showTrackingButton = p.getBoolean(key(widgetId, "show_track_btn"), true),
        )
    }

    fun save(context: Context, widgetId: Int, config: WidgetConfig) {
        prefs(context).edit()
            .putString(key(widgetId, "source_type"), config.sourceType.key)
            .apply {
                if (config.sourceId != null) {
                    putString(key(widgetId, "source_id"), config.sourceId)
                } else {
                    remove(key(widgetId, "source_id"))
                }
            }
            .putBoolean(key(widgetId, "hide_done"), config.hideDone)
            .putString(key(widgetId, "sort_order"), config.sortOrder.key)
            .putString(key(widgetId, "font_size"), config.fontSize.key)
            .putInt(key(widgetId, "opacity"), WidgetConfig.clampOpacity(config.opacity))
            .putString(key(widgetId, "theme"), config.theme.key)
            .putBoolean(key(widgetId, "show_track_btn"), config.showTrackingButton)
            .commit()

        TaskListWidgetProvider.setSelectedProjectId(
            context,
            widgetId,
            if (config.sourceType == WidgetSourceType.PROJECT) config.sourceId else null,
        )
    }

    fun delete(context: Context, widgetId: Int) {
        prefs(context).edit()
            .remove(key(widgetId, "source_type"))
            .remove(key(widgetId, "source_id"))
            .remove(key(widgetId, "hide_done"))
            .remove(key(widgetId, "sort_order"))
            .remove(key(widgetId, "font_size"))
            .remove(key(widgetId, "opacity"))
            .remove(key(widgetId, "theme"))
            .remove(key(widgetId, "show_track_btn"))
            .apply()
    }
}
