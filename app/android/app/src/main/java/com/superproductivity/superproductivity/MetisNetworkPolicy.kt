package com.superproductivity.superproductivity

import android.app.AlertDialog
import android.content.Context
import android.net.Uri
import android.webkit.ServiceWorkerClient
import android.webkit.ServiceWorkerController
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebView
import com.getcapacitor.Bridge
import com.getcapacitor.BridgeWebViewClient
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import java.io.ByteArrayInputStream
import java.util.concurrent.CopyOnWriteArraySet
import okhttp3.OkHttpClient
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature

/** A device-local preference, enforced in native code rather than plugin JavaScript. */
internal object MetisNetworkPolicy {
    const val BLOCKED = "Internet access is disabled in Metis Local Network Only mode."
    private const val PREFS = "metis_network_policy"
    @Volatile private var restricted = false
    private val internetClients = CopyOnWriteArraySet<OkHttpClient>()

    fun registerInternetClient(client: OkHttpClient) { internetClients.add(client) }

    fun initialize(context: Context) {
        restricted = context.getSharedPreferences(MetisProfileStorage.name(PREFS), Context.MODE_PRIVATE).getBoolean("restricted", false)
    }

    fun isRestricted(): Boolean = restricted

    fun set(context: Context, value: Boolean) {
        require(context.getSharedPreferences(MetisProfileStorage.name(PREFS), Context.MODE_PRIVATE).edit().putBoolean("restricted", value).commit())
        restricted = value
        if (value) internetClients.forEach { client ->
            client.dispatcher.cancelAll()
            client.connectionPool.evictAll()
        }
    }

    /** The app's own intercepted asset origin is not a network destination. */
    fun allowWebRequest(url: Uri, appUrl: Uri): Boolean {
        if (!restricted) return true
        if (url.scheme in setOf("data", "blob", "about", "file", "content")) return true
        return url.scheme == appUrl.scheme && url.host == appUrl.host && url.port == appUrl.port &&
            !url.path.orEmpty().startsWith(Bridge.CAPACITOR_HTTP_INTERCEPTOR_START)
    }

    fun blockedResponse(): WebResourceResponse = WebResourceResponse(
        "text/plain", "UTF-8", 403, "Forbidden", emptyMap(),
        ByteArrayInputStream(BLOCKED.toByteArray(Charsets.UTF_8))
    )

    fun install(bridge: Bridge) {
        val origin = Uri.parse(bridge.appUrl)
        bridge.setWebViewClient(object : BridgeWebViewClient(bridge) {
            override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse? {
                if (!allowWebRequest(request.url, origin)) return blockedResponse()
                return super.shouldInterceptRequest(view, request)
            }
            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
                if (restricted && !allowWebRequest(request.url, origin)) return true
                return super.shouldOverrideUrlLoading(view, request)
            }
        })
        val workers = ServiceWorkerController.getInstance()
        if (restricted || bridge.config.isResolveServiceWorkerRequests) workers.setServiceWorkerClient(object : ServiceWorkerClient() {
            override fun shouldInterceptRequest(request: WebResourceRequest): WebResourceResponse? {
                if (!allowWebRequest(request.url, origin)) return blockedResponse()
                return bridge.localServer.shouldInterceptRequest(request)
            }
        }) else workers.setServiceWorkerClient(null)
        applyWebSettings(bridge)
        if (restricted && WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT)) {
            // Wi-Fi sync uses native WebDAV; the renderer requires no peer-to-peer
            // transports. Apply this before new plugin frames run.
            WebViewCompat.addDocumentStartJavaScript(bridge.webView, """
                for (const name of ['RTCPeerConnection', 'webkitRTCPeerConnection', 'WebTransport', 'WebSocket']) {
                    try { Object.defineProperty(window, name, { value: undefined, writable: false, configurable: false }); } catch (_) {}
                }
            """.trimIndent(), setOf("*"))
            bridge.webView.stopLoading()
            bridge.webView.loadUrl(bridge.appUrl)
        }
    }

    fun applyWebSettings(bridge: Bridge) {
        bridge.webView.settings.blockNetworkLoads = restricted
        ServiceWorkerController.getInstance().serviceWorkerWebSettings.blockNetworkLoads = restricted
    }
}

@CapacitorPlugin(name = "MetisNetworkPolicy")
class MetisNetworkPolicyPlugin : Plugin() {
    private var confirmationPending = false

    @PluginMethod
    fun get(call: PluginCall) {
        call.resolve(JSObject().put("restricted", MetisNetworkPolicy.isRestricted()))
    }

    @PluginMethod
    fun set(call: PluginCall) {
        val value = call.getBoolean("restricted")
        if (value == null) { call.reject("Invalid network policy."); return }
        activity.runOnUiThread {
            if (confirmationPending) { call.reject("A network change is already pending."); return@runOnUiThread }
            if (value == MetisNetworkPolicy.isRestricted()) {
                call.resolve(JSObject().put("restricted", value)); return@runOnUiThread
            }
            confirmationPending = true
            val message = if (value) "Restrict Metis to local Wi-Fi synchronization? Online integrations and plugin downloads will be blocked." else "Allow Metis to access the internet again? Installed plugins and online integrations will be able to make network requests."
            AlertDialog.Builder(activity)
                .setTitle("Metis network access")
                .setMessage(message)
                .setNegativeButton("Cancel") { _, _ -> call.resolve(JSObject().put("restricted", MetisNetworkPolicy.isRestricted())) }
                .setPositiveButton(if (value) "Restrict network" else "Allow internet") { _, _ ->
                    try {
                        MetisNetworkPolicy.set(context, value)
                        MetisNetworkPolicy.applyWebSettings(bridge)
                        call.resolve(JSObject().put("restricted", value))
                        // Recreate the bridge to close outstanding WebView and Capacitor HTTP requests.
                        bridge.webView.postDelayed({ activity.recreate() }, 250)
                    } catch (_: Exception) { call.reject("Unable to change the network policy.") }
                }
                .setOnCancelListener { call.resolve(JSObject().put("restricted", MetisNetworkPolicy.isRestricted())) }
                .setOnDismissListener { confirmationPending = false }
                .show()
        }
    }
}
