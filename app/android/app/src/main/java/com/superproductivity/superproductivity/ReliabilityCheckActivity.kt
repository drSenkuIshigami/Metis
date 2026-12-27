package com.superproductivity.superproductivity

import android.Manifest
import android.annotation.SuppressLint
import android.app.AlarmManager
import android.content.ComponentName
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.PowerManager
import android.provider.Settings
import android.view.Gravity
import android.widget.Button
import android.widget.LinearLayout
import android.widget.Switch
import android.widget.TextView
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat
import androidx.webkit.WebViewCompat
import com.superproductivity.superproductivity.service.ReminderReliabilityPrefs

/**
 * Native checklist helping Android users keep reminders, alarms, widgets, and
 * optional background Wi-Fi relay working reliably across aggressive OEMs.
 */
class ReliabilityCheckActivity : AppCompatActivity() {

    private lateinit var container: LinearLayout

    private val notificationPermissionLauncher =
        registerForActivityResult(ActivityResultContracts.RequestPermission()) {
            renderItems()
        }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(R.layout.activity_reliability_check)
        container = findViewById(R.id.reliability_items_container)
        findViewById<Button>(R.id.btn_back).setOnClickListener { finish() }
        renderItems()
    }

    override fun onResume() {
        super.onResume()
        renderItems()
    }

    private fun renderItems() {
        container.removeAllViews()

        addSectionHeader(getString(R.string.reliability_section_checks))

        val notificationsOk = NotificationManagerCompat.from(this).areNotificationsEnabled()
        addCheckRow(
            title = getString(R.string.reliability_notifications_title),
            subtitle = getString(
                if (notificationsOk) R.string.reliability_status_ok
                else R.string.reliability_notifications_desc
            ),
            ok = notificationsOk,
            actionLabel = if (notificationsOk) getString(R.string.reliability_open) else getString(R.string.reliability_enable),
        ) {
            if (!notificationsOk && Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
                ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED
            ) {
                notificationPermissionLauncher.launch(Manifest.permission.POST_NOTIFICATIONS)
            } else {
                openAppNotificationSettings()
            }
        }

        val exactAlarmOk = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            getSystemService(AlarmManager::class.java)?.canScheduleExactAlarms() == true
        } else {
            true
        }
        addCheckRow(
            title = getString(R.string.reliability_exact_alarms_title),
            subtitle = getString(
                if (exactAlarmOk) R.string.reliability_status_ok
                else R.string.reliability_exact_alarms_desc
            ),
            ok = exactAlarmOk,
            actionLabel = getString(if (exactAlarmOk) R.string.reliability_open else R.string.reliability_enable),
        ) {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                tryStart(
                    Intent(Settings.ACTION_REQUEST_SCHEDULE_EXACT_ALARM).apply {
                        data = Uri.parse("package:$packageName")
                    },
                    fallback = Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS).apply {
                        data = Uri.parse("package:$packageName")
                    },
                )
            } else {
                openAppDetails()
            }
        }

        val powerManager = getSystemService(PowerManager::class.java)
        val batteryOk = powerManager?.isIgnoringBatteryOptimizations(packageName) == true
        addCheckRow(
            title = getString(R.string.reliability_battery_title),
            subtitle = getString(
                if (batteryOk) R.string.reliability_status_ok
                else R.string.reliability_battery_desc
            ),
            ok = batteryOk,
            actionLabel = getString(if (batteryOk) R.string.reliability_open else R.string.reliability_allow),
        ) {
            requestBatteryExemption(batteryOk)
        }

        val oemTip = oemAutostartTip()
        addCheckRow(
            title = getString(R.string.reliability_autostart_title, oemTip.brand),
            subtitle = oemTip.message,
            ok = null,
            actionLabel = getString(R.string.reliability_open),
        ) {
            openOemAutostart(oemTip.intents)
        }

        val webViewPkg = WebViewCompat.getCurrentWebViewPackage(this)
        val webViewDesc = if (webViewPkg != null) {
            "${webViewPkg.packageName} (${webViewPkg.versionName ?: "unknown"})"
        } else {
            getString(R.string.reliability_webview_unknown)
        }
        addCheckRow(
            title = getString(R.string.reliability_webview_title),
            subtitle = webViewDesc,
            ok = webViewPkg != null,
            actionLabel = null,
            onAction = null,
        )

        addSectionHeader(getString(R.string.reliability_section_preferences))

        addToggleRow(
            title = getString(R.string.reliability_sticky_title),
            subtitle = getString(R.string.reliability_sticky_desc),
            checked = ReminderReliabilityPrefs.isStickyRemindersEnabled(this),
        ) { enabled ->
            ReminderReliabilityPrefs.setStickyRemindersEnabled(this, enabled)
        }

        val snooze30 = ReminderReliabilityPrefs.getMiddleSnoozeMinutes(this) == ReminderReliabilityPrefs.SNOOZE_30M
        addToggleRow(
            title = getString(R.string.reliability_snooze_30_title),
            subtitle = getString(R.string.reliability_snooze_30_desc),
            checked = snooze30,
        ) { enabled ->
            ReminderReliabilityPrefs.setMiddleSnoozeMinutes(
                this,
                if (enabled) ReminderReliabilityPrefs.SNOOZE_30M else ReminderReliabilityPrefs.SNOOZE_10M,
            )
        }

        addToggleRow(
            title = getString(R.string.reliability_wifi_relay_title),
            subtitle = getString(R.string.reliability_wifi_relay_desc),
            checked = ReminderReliabilityPrefs.isKeepWifiRelayAlive(this),
        ) { enabled ->
            ReminderReliabilityPrefs.setKeepWifiRelayAlive(this, enabled)
            if (!enabled) {
                com.superproductivity.superproductivity.service.MetisWifiRelayService.stop(this)
            }
        }

        addSectionHeader(getString(R.string.reliability_section_widgets))

        val widgetsVisible = !com.superproductivity.superproductivity.widget.WidgetPrivacy.isHidden(this)
        addCheckRow(
            title = getString(R.string.reliability_widgets_visibility_title),
            subtitle = getString(
                if (widgetsVisible) R.string.reliability_widgets_visible_desc
                else R.string.reliability_widgets_hidden_desc
            ),
            ok = widgetsVisible,
            actionLabel = null,
            onAction = null,
        )

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val mgr = android.appwidget.AppWidgetManager.getInstance(this)
            val pinSupported = mgr.isRequestPinAppWidgetSupported
            if (pinSupported) {
                addCheckRow(
                    title = getString(R.string.widget_title),
                    subtitle = getString(R.string.widget_description),
                    ok = true,
                    actionLabel = getString(R.string.reliability_pin_widget),
                ) {
                    pinWidget(mgr, com.superproductivity.superproductivity.widget.TaskListWidgetProvider::class.java)
                }
                addCheckRow(
                    title = getString(R.string.quick_capture_title),
                    subtitle = getString(R.string.quick_capture_description),
                    ok = true,
                    actionLabel = getString(R.string.reliability_pin_widget),
                ) {
                    pinWidget(mgr, com.superproductivity.superproductivity.widget.QuickCaptureWidgetProvider::class.java)
                }
                addCheckRow(
                    title = getString(R.string.widget_focus_title),
                    subtitle = getString(R.string.widget_focus_description),
                    ok = true,
                    actionLabel = getString(R.string.reliability_pin_widget),
                ) {
                    pinWidget(mgr, com.superproductivity.superproductivity.widget.FocusTimerWidgetProvider::class.java)
                }
            }
        }
    }

    private fun pinWidget(mgr: android.appwidget.AppWidgetManager, cls: Class<*>) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
        val provider = ComponentName(this, cls)
        val ok = try {
            mgr.requestPinAppWidget(provider, null, null)
        } catch (_: Exception) {
            false
        }
        if (!ok) {
            android.widget.Toast.makeText(
                this,
                getString(R.string.reliability_pin_unavailable),
                android.widget.Toast.LENGTH_SHORT,
            ).show()
        }
    }

    private fun dp(value: Int): Int = (value * resources.displayMetrics.density).toInt()

    private fun addSectionHeader(text: String) {
        val tv = TextView(this).apply {
            this.text = text
            textSize = 13f
            setTypeface(typeface, android.graphics.Typeface.BOLD)
            alpha = 0.72f
            setPadding(dp(4), dp(14), dp(4), dp(6))
        }
        container.addView(tv)
    }

    private fun addCheckRow(
        title: String,
        subtitle: String,
        ok: Boolean?,
        actionLabel: String?,
        onAction: (() -> Unit)?,
    ) {
        val row = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            setPadding(dp(12), dp(12), dp(12), dp(12))
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                LinearLayout.LayoutParams.WRAP_CONTENT,
            ).apply { bottomMargin = dp(8) }
        }

        val badge = TextView(this).apply {
            text = when (ok) {
                true -> "OK"
                false -> "!"
                null -> "i"
            }
            textSize = 12f
            gravity = Gravity.CENTER
            setTypeface(typeface, android.graphics.Typeface.BOLD)
            layoutParams = LinearLayout.LayoutParams(dp(30), dp(30)).apply {
                marginEnd = dp(12)
            }
            setTextColor(
                when (ok) {
                    true -> 0xFF1B5E20.toInt()
                    false -> 0xFFB71C1C.toInt()
                    null -> 0xFF1565C0.toInt()
                }
            )
        }
        row.addView(badge)

        val textCol = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
        }
        textCol.addView(TextView(this).apply {
            text = title
            textSize = 15f
            setTypeface(typeface, android.graphics.Typeface.BOLD)
        })
        textCol.addView(TextView(this).apply {
            text = subtitle
            textSize = 13f
            alpha = 0.78f
            setPadding(0, dp(2), 0, 0)
        })
        row.addView(textCol)

        if (actionLabel != null && onAction != null) {
            row.addView(Button(this).apply {
                text = actionLabel
                isAllCaps = false
                setOnClickListener { onAction() }
            })
        }

        container.addView(row)
    }

    private fun addToggleRow(
        title: String,
        subtitle: String,
        checked: Boolean,
        onToggle: (Boolean) -> Unit,
    ) {
        val row = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            setPadding(dp(12), dp(10), dp(12), dp(10))
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                LinearLayout.LayoutParams.WRAP_CONTENT,
            ).apply { bottomMargin = dp(8) }
        }
        val textCol = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
        }
        textCol.addView(TextView(this).apply {
            text = title
            textSize = 15f
            setTypeface(typeface, android.graphics.Typeface.BOLD)
        })
        textCol.addView(TextView(this).apply {
            text = subtitle
            textSize = 13f
            alpha = 0.78f
            setPadding(0, dp(2), dp(10), 0)
        })
        val toggle = Switch(this).apply {
            isChecked = checked
            setOnCheckedChangeListener { _, isChecked -> onToggle(isChecked) }
        }
        row.addView(textCol)
        row.addView(toggle)
        container.addView(row)
    }

    private fun openAppNotificationSettings() {
        val intent = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).apply {
                putExtra(Settings.EXTRA_APP_PACKAGE, packageName)
            }
        } else {
            Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS).apply {
                data = Uri.parse("package:$packageName")
            }
        }
        tryStart(intent, fallback = Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS).apply {
            data = Uri.parse("package:$packageName")
        })
    }

    @SuppressLint("BatteryLife")
    private fun requestBatteryExemption(alreadyExempt: Boolean) {
        if (alreadyExempt) {
            tryStart(
                Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS),
                fallback = Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS).apply {
                    data = Uri.parse("package:$packageName")
                },
            )
            return
        }
        tryStart(
            Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS).apply {
                data = Uri.parse("package:$packageName")
            },
            fallback = Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS),
        )
    }

    private fun openAppDetails() {
        tryStart(
            Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS).apply {
                data = Uri.parse("package:$packageName")
            },
            fallback = null,
        )
    }

    private fun openOemAutostart(candidates: List<Intent>) {
        for (intent in candidates) {
            try {
                intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                startActivity(intent)
                return
            } catch (_: Exception) {
            }
        }
        openAppDetails()
    }

    private fun tryStart(primary: Intent, fallback: Intent?) {
        try {
            startActivity(primary)
        } catch (_: Exception) {
            if (fallback != null) {
                try {
                    startActivity(fallback)
                } catch (_: Exception) {
                }
            }
        }
    }

    private data class OemTip(val brand: String, val message: String, val intents: List<Intent>)

    private fun oemAutostartTip(): OemTip {
        val mfg = Build.MANUFACTURER.lowercase()
        return when {
            mfg.contains("xiaomi") || mfg.contains("redmi") || mfg.contains("poco") -> OemTip(
                "Xiaomi / HyperOS",
                "Enable Autostart and set Battery saver to No restrictions.",
                listOf(
                    Intent().setComponent(ComponentName("com.miui.securitycenter", "com.miui.permcenter.autostart.AutoStartManagementActivity")),
                ),
            )
            mfg.contains("samsung") -> OemTip(
                "Samsung",
                "Set Battery to Unrestricted and exclude Metis from Sleeping apps.",
                listOf(
                    Intent().setComponent(ComponentName("com.samsung.android.lool", "com.samsung.android.sm.ui.battery.BatteryActivity")),
                    Intent().setComponent(ComponentName("com.samsung.android.sm", "com.samsung.android.sm.ui.battery.BatteryActivity")),
                ),
            )
            mfg.contains("huawei") || mfg.contains("honor") -> OemTip(
                "Huawei / Honor",
                "Disable automatic management under App launch and allow background running.",
                listOf(
                    Intent().setComponent(ComponentName("com.huawei.systemmanager", "com.huawei.systemmanager.startupmgr.ui.StartupNormalAppListActivity")),
                    Intent().setComponent(ComponentName("com.huawei.systemmanager", "com.huawei.systemmanager.optimize.process.ProtectActivity")),
                ),
            )
            mfg.contains("oppo") || mfg.contains("realme") || mfg.contains("oneplus") -> OemTip(
                "OPPO / Realme / OnePlus",
                "Allow Auto-launch and background activity in App battery management.",
                listOf(
                    Intent().setComponent(ComponentName("com.coloros.safecenter", "com.coloros.safecenter.permission.startup.StartupAppListActivity")),
                    Intent().setComponent(ComponentName("com.oplus.battery", "com.oplus.powermanager.fuelgaue.PowerUsageModelActivity")),
                ),
            )
            mfg.contains("vivo") || mfg.contains("iqoo") -> OemTip(
                "Vivo",
                "Allow Autostart and high background power usage.",
                listOf(
                    Intent().setComponent(ComponentName("com.vivo.permissionmanager", "com.vivo.permissionmanager.activity.BgStartUpManagerActivity")),
                    Intent().setComponent(ComponentName("com.iqoo.secure", "com.iqoo.secure.ui.phoneoptimize.AddWhiteListActivity")),
                ),
            )
            else -> OemTip(
                Build.MANUFACTURER.ifBlank { "Android" },
                "Keep background activity unrestricted so alarms and widgets stay responsive.",
                emptyList(),
            )
        }
    }
}
