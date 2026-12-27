package com.superproductivity.superproductivity.widget

import android.content.Context
import android.content.res.Configuration
import android.graphics.Color
import android.os.Build
import com.superproductivity.superproductivity.R

internal data class WidgetPalette(
    val background: Int,
    val backgroundRgb: Int,
    val backgroundAlpha: Int,
    val ink: Int,
    val inkMuted: Int,
    val separator: Int,
    val accent: Int,
)

internal object WidgetThemePalette {
    fun resolve(context: Context, config: WidgetConfig): WidgetPalette {
        val alpha = WidgetConfig.alphaForOpacity(config.opacity)
        val systemDark =
            (context.resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK) ==
                Configuration.UI_MODE_NIGHT_YES

        val useDark = when (config.theme) {
            WidgetThemeMode.DARK -> true
            WidgetThemeMode.LIGHT -> false
            WidgetThemeMode.SYSTEM, WidgetThemeMode.DYNAMIC -> systemDark
        }

        if (config.theme == WidgetThemeMode.DYNAMIC && Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            val baseBg = context.getColor(
                if (useDark) android.R.color.system_neutral1_900 else android.R.color.system_neutral1_50
            )
            val ink = context.getColor(
                if (useDark) android.R.color.system_neutral1_50 else android.R.color.system_neutral1_900
            )
            val inkMuted = context.getColor(
                if (useDark) android.R.color.system_neutral2_300 else android.R.color.system_neutral2_600
            )
            val accent = context.getColor(
                if (useDark) android.R.color.system_accent1_200 else android.R.color.system_accent1_600
            )
            return WidgetPalette(
                background = withAlpha(baseBg, alpha),
                backgroundRgb = opaqueRgb(baseBg),
                backgroundAlpha = alpha,
                ink = ink,
                inkMuted = inkMuted,
                separator = withAlpha(ink, 28),
                accent = accent,
            )
        }

        return if (useDark) {
            val base = Color.parseColor("#131314")
            WidgetPalette(
                background = withAlpha(base, alpha),
                backgroundRgb = base,
                backgroundAlpha = alpha,
                ink = Color.parseColor("#E6E6E6"),
                inkMuted = Color.parseColor("#B3EBEBEB"),
                separator = Color.parseColor("#24FFFFFF"),
                accent = Color.parseColor("#A05DB1"),
            )
        } else {
            val base = Color.parseColor("#FFFFFF")
            WidgetPalette(
                background = withAlpha(base, alpha),
                backgroundRgb = base,
                backgroundAlpha = alpha,
                ink = Color.parseColor("#1F2328"),
                inkMuted = Color.parseColor("#656D76"),
                separator = Color.parseColor("#1F000000"),
                accent = context.getColor(R.color.widget_brand),
            )
        }
    }

    internal fun opaqueRgb(color: Int): Int =
        Color.rgb(Color.red(color), Color.green(color), Color.blue(color))

    private fun withAlpha(color: Int, alpha: Int): Int =
        Color.argb(alpha.coerceIn(0, 255), Color.red(color), Color.green(color), Color.blue(color))
}
