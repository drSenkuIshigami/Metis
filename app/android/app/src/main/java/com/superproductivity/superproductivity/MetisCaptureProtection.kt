package com.superproductivity.superproductivity

import android.app.Activity
import android.app.AlertDialog
import android.app.Application
import android.content.Context
import android.os.Bundle
import android.view.WindowManager
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import java.util.Collections
import java.util.WeakHashMap
import com.superproductivity.superproductivity.widget.WidgetPrivacy

/** Device-local protection for every Metis activity, including activities created later. */
internal object MetisCaptureProtection : Application.ActivityLifecycleCallbacks {
    private const val PREFS = "metis_capture_protection"
    private const val FLAG = WindowManager.LayoutParams.FLAG_SECURE
    private val activities = Collections.newSetFromMap(WeakHashMap<Activity, Boolean>())
    private val ownedFlags = Collections.newSetFromMap(WeakHashMap<Activity, Boolean>())
    @Volatile private var enabled = false

    fun initialize(application: Application) {
        enabled = application.getSharedPreferences(MetisProfileStorage.name(PREFS), Context.MODE_PRIVATE).getBoolean("enabled", false)
        application.registerActivityLifecycleCallbacks(this)
    }

    fun isEnabled(): Boolean = enabled

    fun set(context: Context, value: Boolean) {
        require(context.getSharedPreferences(MetisProfileStorage.name(PREFS), Context.MODE_PRIVATE).edit().putBoolean("enabled", value).commit())
        enabled = value
        activities.toList().forEach(::apply)
        WidgetPrivacy.refresh(context)
    }

    private fun apply(activity: Activity) {
        val window = activity.window ?: return
        if (enabled && (window.attributes.flags and FLAG) == 0) {
            window.addFlags(FLAG)
            ownedFlags.add(activity)
        } else if (!enabled && ownedFlags.remove(activity)) {
            // Preserve secure flags set independently by another native feature.
            window.clearFlags(FLAG)
        }
    }

    override fun onActivityPreCreated(activity: Activity, savedInstanceState: Bundle?) {
        activities.add(activity)
        apply(activity)
    }
    override fun onActivityCreated(activity: Activity, savedInstanceState: Bundle?) {
        activities.add(activity)
        apply(activity)
    }
    override fun onActivityStarted(activity: Activity) { apply(activity) }
    override fun onActivityResumed(activity: Activity) { apply(activity) }
    override fun onActivityPaused(activity: Activity) = Unit
    override fun onActivityStopped(activity: Activity) = Unit
    override fun onActivitySaveInstanceState(activity: Activity, outState: Bundle) = Unit
    override fun onActivityDestroyed(activity: Activity) {
        activities.remove(activity)
        ownedFlags.remove(activity)
    }
}

@CapacitorPlugin(name = "MetisCaptureProtection")
class MetisCaptureProtectionPlugin : Plugin() {
    private var confirmationPending = false

    private fun status(): JSObject = JSObject().put("supported", true).put("enabled", MetisCaptureProtection.isEnabled())

    @PluginMethod
    fun get(call: PluginCall) {
        activity.runOnUiThread { call.resolve(status()) }
    }

    @PluginMethod
    fun set(call: PluginCall) {
        val value = call.getBoolean("enabled")
        if (value == null) { call.reject("Invalid capture protection request."); return }
        activity.runOnUiThread {
            if (confirmationPending) { call.reject("A capture protection change is already pending."); return@runOnUiThread }
            if (value == MetisCaptureProtection.isEnabled()) { call.resolve(status()); return@runOnUiThread }
            confirmationPending = true
            val prompt = AlertDialog.Builder(activity)
                .setTitle("Metis screen capture protection")
                .setMessage(if (value) "Protect Metis from screenshots and screen recording?" else "Allow Metis to appear in screenshots, recordings and screen shares again?")
                .setNegativeButton("Cancel") { _, _ -> call.resolve(status()) }
                .setPositiveButton(if (value) "Protect screen" else "Allow capture") { _, _ ->
                    try {
                        MetisCaptureProtection.set(context, value)
                        call.resolve(status())
                    } catch (_: Exception) { call.reject("Unable to change screen capture protection.") }
                }
                .setOnCancelListener { call.resolve(status()) }
                .setOnDismissListener { confirmationPending = false }
                .create()
            if (MetisCaptureProtection.isEnabled()) prompt.window?.addFlags(WindowManager.LayoutParams.FLAG_SECURE)
            prompt.show()
        }
    }
}
