package com.superproductivity.superproductivity

import android.webkit.JavascriptInterface
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import com.getcapacitor.plugin.CapacitorHttp
import com.capacitorjs.plugins.browser.BrowserPlugin

/** Register under the existing Capacitor IDs so raw bridge calls are guarded too. */
@CapacitorPlugin(name = "CapacitorHttp")
class MetisRestrictedHttpPlugin : CapacitorHttp() {
    @JavascriptInterface override fun isEnabled(): Boolean = !MetisNetworkPolicy.isRestricted() && super.isEnabled()

    private fun allowed(call: PluginCall): Boolean {
        if (!MetisNetworkPolicy.isRestricted()) return true
        call.reject(MetisNetworkPolicy.BLOCKED, "METIS_LOCAL_ONLY")
        return false
    }
    @PluginMethod override fun request(call: PluginCall) { if (allowed(call)) super.request(call) }
    @PluginMethod override fun get(call: PluginCall) { if (allowed(call)) super.get(call) }
    @PluginMethod override fun post(call: PluginCall) { if (allowed(call)) super.post(call) }
    @PluginMethod override fun put(call: PluginCall) { if (allowed(call)) super.put(call) }
    @PluginMethod override fun patch(call: PluginCall) { if (allowed(call)) super.patch(call) }
    @PluginMethod override fun delete(call: PluginCall) { if (allowed(call)) super.delete(call) }
}

@CapacitorPlugin(name = "Browser")
class MetisRestrictedBrowserPlugin : BrowserPlugin() {
    @PluginMethod override fun open(call: PluginCall) {
        if (MetisNetworkPolicy.isRestricted()) call.reject(MetisNetworkPolicy.BLOCKED, "METIS_LOCAL_ONLY")
        else super.open(call)
    }
}
