package com.superproductivity.plugins.webdavhttp

import com.superproductivity.superproductivity.MetisProfileStorage
import android.content.Context
import com.superproductivity.superproductivity.MetisNetworkPolicy
import java.net.Proxy
import android.util.Base64
import androidx.activity.result.ActivityResult
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.ActivityCallback
import com.getcapacitor.annotation.CapacitorPlugin
import com.google.zxing.integration.android.IntentIntegrator
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.OkHttpClient
import okhttp3.Request
import org.json.JSONObject
import java.net.DatagramPacket
import java.net.DatagramSocket
import java.net.InetAddress
import java.net.NetworkInterface
import java.net.SocketTimeoutException
import java.security.KeyStore
import java.security.MessageDigest
import java.security.cert.CertificateFactory
import java.security.cert.CertificateException
import java.security.cert.X509Certificate
import java.util.concurrent.TimeUnit
import javax.net.ssl.SSLContext
import javax.net.ssl.TrustManagerFactory
import javax.net.ssl.X509TrustManager
import kotlinx.coroutines.*

internal class WifiConnectionFailure(message: String) : Exception(message)

/** Only known diagnostic messages cross the bridge. Network exception text may
 * contain the URL, workspace path or credentials. */
internal fun wifiFailureMessage(error: Exception, stage: String): String = when (error) {
    is WifiConnectionFailure -> error.message!!
    is javax.net.ssl.SSLException -> "$stage: Windows certificate verification failed. Scan the current QR code."
    is SocketTimeoutException -> "$stage: Windows did not respond in time. Check the PC address and LAN access."
    is java.net.ConnectException -> "$stage: Windows refused the connection. Open Wi-Fi Sync on the PC."
    is java.io.IOException -> "$stage: Network connection lost. Check the local network and VPN."
    else -> "$stage: Could not verify this connection. Check the pairing and active profile."
}

internal object MetisWifiTrust {
    private fun preferences(context: Context) =
        context.getSharedPreferences(MetisProfileStorage.name("metis_wifi"), Context.MODE_PRIVATE)

    fun saved(context: Context, key: String): String? = preferences(context).getString(key, null)

    fun checkedUrl(value: String): String {
        val url = value.toHttpUrl()
        require(url.isHttps && url.port == 2347 && url.encodedPath == "/" &&
            url.username.isEmpty() && url.password.isEmpty() && url.query == null &&
            url.fragment == null && url.host.matches(Regex("[0-9.]+")))
        // Accept only literal RFC1918 IPv4 addresses; never resolve a QR host through DNS.
        val octets = url.host.split('.')
        require(octets.size == 4 && octets.all { it.isNotEmpty() && it.toIntOrNull()?.let { part -> part in 0..255 } == true })
        val first = octets[0].toInt()
        val second = octets[1].toInt()
        require(first == 10 || (first == 192 && second == 168) || (first == 172 && second in 16..31))
        return url.toString()
    }

    fun client(base: OkHttpClient, ca: String): OkHttpClient {
        val cert = CertificateFactory.getInstance("X.509")
            .generateCertificate(Base64.decode(ca, Base64.DEFAULT).inputStream()) as X509Certificate
        cert.checkValidity()
        require(cert.basicConstraints >= 0)
        val store = KeyStore.getInstance(KeyStore.getDefaultType()).apply {
            load(null)
            setCertificateEntry("metis", cert)
        }
        val factory = TrustManagerFactory.getInstance(TrustManagerFactory.getDefaultAlgorithm())
        factory.init(store)
        val trust = factory.trustManagers.filterIsInstance<X509TrustManager>().single()
        val tls = SSLContext.getInstance("TLS").apply { init(null, arrayOf(trust), null) }
        return base.newBuilder().proxy(Proxy.NO_PROXY).sslSocketFactory(tls.socketFactory, trust)
            .followRedirects(false).followSslRedirects(false).build()
    }

    fun redeem(code: String): JSObject {
        val match = Regex("^M2:([0-9.]{7,15}):([A-Za-z0-9_-]{22})\\.([A-Za-z0-9_-]{43})$")
            .matchEntire(code) ?: throw IllegalArgumentException("Invalid pairing code.")
        val url = checkedUrl("https://${match.groupValues[1]}:2347/")
        val token = match.groupValues[2]
        val pin = Base64.decode(match.groupValues[3], Base64.URL_SAFE or Base64.NO_WRAP or Base64.NO_PADDING)
        val trust = object : X509TrustManager {
            override fun getAcceptedIssuers(): Array<X509Certificate> = emptyArray()
            override fun checkClientTrusted(chain: Array<X509Certificate>, authType: String) {
                throw CertificateException("Client certificates are unsupported.")
            }
            override fun checkServerTrusted(chain: Array<X509Certificate>, authType: String) {
                val cert = chain.firstOrNull() ?: throw CertificateException("Missing certificate.")
                cert.checkValidity()
                val digest = MessageDigest.getInstance("SHA-256").digest(cert.encoded)
                if (!MessageDigest.isEqual(digest, pin)) {
                    throw CertificateException("Pairing certificate does not match.")
                }
            }
        }
        val tls = SSLContext.getInstance("TLS").apply { init(null, arrayOf(trust), null) }
        val client = OkHttpClient.Builder().proxy(Proxy.NO_PROXY).sslSocketFactory(tls.socketFactory, trust)
            .followRedirects(false).followSslRedirects(false)
            .connectTimeout(5, TimeUnit.SECONDS).readTimeout(5, TimeUnit.SECONDS).build()
        val request = Request.Builder().url(url + "metis-pair")
            .header("Authorization", "Bearer $token").build()
        client.newCall(request).execute().use { response ->
            require(response.isSuccessful)
            val data = JSObject(response.body?.string() ?: error("Empty pairing response."))
            require(data.getString("url") == url)
            return data
        }
    }

    fun forRequest(context: Context, base: OkHttpClient, request: Request): OkHttpClient {
        val savedUrl = saved(context, "url")?.toHttpUrl()
        val ca = saved(context, "ca")
        val paired = savedUrl != null && ca != null && request.url.scheme == savedUrl.scheme &&
            request.url.host == savedUrl.host && request.url.port == savedUrl.port &&
            request.url.username.isEmpty() && request.url.password.isEmpty()
        if (MetisNetworkPolicy.isRestricted() && !paired) throw java.io.IOException(MetisNetworkPolicy.BLOCKED)
        return if (paired) client(base, requireNotNull(ca)) else base
    }

    fun verifyIdentity(ca: String, id: String) {
        val digest = MessageDigest.getInstance("SHA-256").digest(Base64.decode(ca, Base64.DEFAULT))
            .joinToString("") { "%02x".format(it.toInt() and 255) }
        require(digest == id)
    }

    fun verify(url: String, ca: String, id: String) {
        val checked = checkedUrl(url)
        verifyIdentity(ca, id)
        val probe = client(OkHttpClient.Builder().connectTimeout(10, TimeUnit.SECONDS)
            .readTimeout(10, TimeUnit.SECONDS).build(), ca)
        probe.newCall(Request.Builder().url(checked).head().build()).execute().use {
            if (it.code == 403) throw WifiConnectionFailure("The PC is using selective sync. Check the saved connection mode.")
            if (it.code != 401) throw WifiConnectionFailure("Windows verification returned HTTP ${it.code}. Check the PC address.")
        }
    }

    fun verifyAndSave(context: Context, url: String, ca: String, id: String) {
        verify(url, ca, id)
        saveVerified(context, url, ca, id)
    }

    fun saveVerified(context: Context, url: String, ca: String, id: String) {
        require(preferences(context).edit().putString("url", checkedUrl(url)).putString("ca", ca)
            .putString("id", id).commit())
    }

    fun discoverAddress(id: String, fallback: String?): String? {
        require(id.matches(Regex("[a-f0-9]{64}")))
        return DatagramSocket().use { socket ->
            socket.broadcast = true
            socket.soTimeout = 2000
            val query = "metis-discover:$id".toByteArray()
            val broadcasts = NetworkInterface.getNetworkInterfaces().toList()
                .flatMap { it.interfaceAddresses }.mapNotNull { it.broadcast }.toSet() + InetAddress.getByName("255.255.255.255")
            broadcasts.forEach { destination ->
                runCatching { socket.send(DatagramPacket(query, query.size, destination, 2346)) }
            }
            val buffer = ByteArray(1024)
            val deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(3)
            var found: String? = null
            while (found == null && System.nanoTime() < deadline) {
                val response = DatagramPacket(buffer, buffer.size)
                try {
                    socket.receive(response)
                    runCatching {
                        val data = JSONObject(String(response.data, 0, response.length))
                        if (data.optString("id") == id) {
                            val candidate = checkedUrl(data.getString("url"))
                            if (candidate.toHttpUrl().host == response.address.hostAddress) found = candidate
                        }
                    }
                } catch (_: SocketTimeoutException) {
                    break
                }
            }
            found
        } ?: fallback
    }
}

@CapacitorPlugin(name = "MetisWifi")
class MetisWifiPlugin : Plugin() {
    @PluginMethod
    fun listWorkspaceHosts(call: PluginCall) {
        GlobalScope.launch(Dispatchers.IO) {
            try { call.resolve(JSObject().put("supported", android.os.Build.VERSION.SDK_INT >= 28).put("hosts", MetisPhoneWorkspace.hosts(context))) }
            catch (_: Exception) { call.reject("Unable to read saved Wi-Fi connections.") }
        }
    }

    @PluginMethod
    fun probeWifiHost(call: PluginCall) {
        GlobalScope.launch(Dispatchers.IO) {
            val url = runCatching {
                MetisPhoneWorkspace.probe(context, call.getString("id") ?: error("Missing host"),
                    call.getBoolean("discover", false) == true)
            }.getOrNull()
            call.resolve(JSObject().put("url", url ?: JSONObject.NULL))
        }
    }

    @PluginMethod
    fun connectWorkspaceHost(call: PluginCall) {
        GlobalScope.launch(Dispatchers.IO) {
            try { call.resolve(MetisPhoneWorkspace.connect(context, call.getObject("host") ?: error("Missing host"))) }
            catch (e: Exception) { call.reject(wifiFailureMessage(e, "Full-profile pairing")) }
        }
    }

    @PluginMethod
    fun connectScopedHost(call: PluginCall) {
        GlobalScope.launch(Dispatchers.IO) {
            try {
                call.resolve(MetisPhoneWorkspace.connectScoped(context,
                    call.getObject("host") ?: error("Missing host"),
                    call.getObject("scope") ?: error("Missing target scope"),
                    call.getString("bootstrapSource") ?: "phone"))
            } catch (e: Exception) { call.reject(wifiFailureMessage(e, "Selected-project pairing")) }
        }
    }

    @PluginMethod
    fun listScopedHosts(call: PluginCall) {
        GlobalScope.launch(Dispatchers.IO) {
            try { call.resolve(JSObject().put("hosts", MetisPhoneWorkspace.scopedHosts(context))) }
            catch (_: Exception) { call.reject("Unable to list selective sync targets.") }
        }
    }

    @PluginMethod
    fun reconnectScopedHost(call: PluginCall) {
        GlobalScope.launch(Dispatchers.IO) {
            try {
                call.resolve(MetisPhoneWorkspace.reconnectScoped(
                    context, call.getString("id") ?: error("Missing host"), call.getString("scannedUrl"),
                ))
            }
            catch (e: Exception) { call.reject(wifiFailureMessage(e, "Selected-project reconnect")) }
        }
    }

    @PluginMethod
    fun reviseScopedHost(call: PluginCall) {
        GlobalScope.launch(Dispatchers.IO) {
            try {
                call.resolve(MetisPhoneWorkspace.reviseScopedOnHost(
                    context,
                    call.getString("id") ?: error("Missing host"),
                    call.getObject("scope") ?: error("Missing scope"),
                ))
            } catch (e: Exception) { call.reject(e.message ?: "Unable to update target scope on PC.") }
        }
    }

    @PluginMethod
    fun acceptScopedRevision(call: PluginCall) {
        GlobalScope.launch(Dispatchers.IO) {
            try {
                call.resolve(MetisPhoneWorkspace.acceptScopedRevision(
                    context,
                    call.getString("id") ?: error("Missing host"),
                    call.getObject("scope") ?: error("Missing scope"),
                ))
            } catch (_: Exception) { call.reject("Unable to accept updated target scope.") }
        }
    }

    @PluginMethod
    fun scopedDeliveryRequest(call: PluginCall) {
        GlobalScope.launch(Dispatchers.IO) {
            try { call.resolve(MetisPhoneWorkspace.scopedDeliveryRequest(context, call.data)) }
            catch (_: Exception) { call.reject("Unable to exchange selective sync deliveries.") }
        }
    }

    @PluginMethod
    fun reconnectWorkspaceHost(call: PluginCall) {
        GlobalScope.launch(Dispatchers.IO) {
            try {
                call.resolve(MetisPhoneWorkspace.reconnect(
                    context, call.getString("id") ?: error("Missing host"), call.getString("scannedUrl"),
                ))
            } catch (e: Exception) { call.reject(wifiFailureMessage(e, "Full-profile reconnect")) }
        }
    }

    @PluginMethod
    fun renameWorkspaceHost(call: PluginCall) {
        GlobalScope.launch(Dispatchers.IO) {
            try {
                MetisPhoneWorkspace.rename(context, call.getString("id") ?: error("Missing host"), call.getString("label") ?: "")
                call.resolve()
            } catch (_: Exception) { call.reject("Unable to rename connection.") }
        }
    }

    @PluginMethod
    fun disconnectWorkspaceHost(call: PluginCall) {
        GlobalScope.launch(Dispatchers.IO) {
            try {
                MetisPhoneWorkspace.disconnect(context, call.getString("id") ?: error("Missing host"))
                call.resolve()
            } catch (_: Exception) { call.reject("Unable to disconnect the PC.") }
        }
    }
    @PluginMethod
    fun scan(call: PluginCall) {
        val intent = IntentIntegrator(activity)
            .setDesiredBarcodeFormats(IntentIntegrator.QR_CODE)
            .setPrompt("Scan the Metis Wi-Fi Sync QR code")
            .setBeepEnabled(false).createScanIntent()
        startActivityForResult(call, intent, "scanResult")
    }

    @ActivityCallback
    private fun scanResult(call: PluginCall, result: ActivityResult) {
        val scanned = IntentIntegrator.parseActivityResult(result.resultCode, result.data)
        val text = scanned?.contents
        if (text == null) call.resolve(JSObject())
        else call.resolve(JSObject().put("text", text))
    }

    @PluginMethod
    fun redeem(call: PluginCall) {
        GlobalScope.launch(Dispatchers.IO) {
            try {
                call.resolve(MetisWifiTrust.redeem(call.getString("code") ?: ""))
            } catch (e: Exception) {
                call.reject(wifiFailureMessage(e, "QR verification"))
            }
        }
    }

    @PluginMethod
    fun pair(call: PluginCall) {
        GlobalScope.launch(Dispatchers.IO) {
            try {
                MetisWifiTrust.verifyAndSave(context, call.getString("url") ?: "",
                    call.getString("ca") ?: "", call.getString("id") ?: "")
                call.resolve()
            } catch (_: Exception) {
                call.reject("Unable to verify the paired Windows host.")
            }
        }
    }

    @PluginMethod
    fun openReliabilityCheck(call: PluginCall) {
        val currentActivity = activity
        if (currentActivity == null) {
            call.reject("Activity unavailable.")
            return
        }
        currentActivity.runOnUiThread {
            try {
                currentActivity.startActivity(
                    android.content.Intent(
                        currentActivity,
                        com.superproductivity.superproductivity.ReliabilityCheckActivity::class.java,
                    ),
                )
                call.resolve()
            } catch (e: Exception) {
                call.reject("Unable to open Reliability Check.")
            }
        }
    }

    @PluginMethod
    fun discover(call: PluginCall) {
        GlobalScope.launch(Dispatchers.IO) {
            val id = MetisWifiTrust.saved(context, "id")
            val ca = MetisWifiTrust.saved(context, "ca")
            if (id == null || ca == null) {
                call.resolve(JSObject())
                return@launch
            }
            try {
                val url = MetisWifiTrust.discoverAddress(id, MetisWifiTrust.saved(context, "url")) ?: error("No host")
                MetisWifiTrust.verifyAndSave(context, url, ca, id)
                call.resolve(JSObject().put("url", url))
            } catch (_: Exception) {
                call.resolve(JSObject())
            }
        }
    }
}
