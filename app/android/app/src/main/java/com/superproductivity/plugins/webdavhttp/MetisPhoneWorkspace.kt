package com.superproductivity.plugins.webdavhttp

import android.content.Context
import android.content.SharedPreferences
import android.os.Build
import android.util.Base64
import androidx.security.crypto.EncryptedSharedPreferences
import androidx.security.crypto.MasterKey
import com.getcapacitor.JSObject
import com.superproductivity.superproductivity.MetisProfileStorage
import kotlinx.coroutines.*
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.io.IOException
import java.security.SecureRandom
import java.util.concurrent.TimeUnit

/** Keep only explicitly connected PCs in memory. Backgrounding stops all network
 * work, while a return to the same process resumes the previously active relays. */
internal class ForegroundRelaySessions {
    private class Session(val start: () -> (() -> Unit)) {
        var stop: (() -> Unit)? = null
    }

    private val sessions = mutableMapOf<String, Session>()
    private var foreground = false

    @Synchronized
    fun connect(id: String, start: () -> (() -> Unit)) {
        check(foreground) { "Keep Metis open while connecting the phone workspace." }
        remove(id)
        sessions[id] = Session(start).also { it.stop = it.start() }
    }

    @Synchronized
    fun remove(id: String) {
        sessions.remove(id)?.stop?.invoke()
    }

    @Synchronized
    fun ids(): List<String> = sessions.keys.toList()

    @Synchronized
    fun pause() {
        foreground = false
        sessions.values.forEach {
            it.stop?.invoke()
            it.stop = null
        }
    }

    @Synchronized
    fun resume() {
        foreground = true
        sessions.values.forEach { if (it.stop == null) it.stop = it.start() }
    }
}

/** One canonical encrypted sync-file workspace per local Android profile. */
internal object MetisPhoneWorkspace {
    private val random = SecureRandom()
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private val jsonType = "application/json".toMediaType()
    private var preferences: SharedPreferences? = null
    private val workspaceFiles = mutableMapOf<File, PhoneWorkspaceFiles>()
    private val relays = ForegroundRelaySessions()

    @Synchronized
    private fun prefs(context: Context): SharedPreferences {
        check(Build.VERSION.SDK_INT >= 28) { "Phone workspace sync requires Android 9 or newer." }
        return preferences ?: EncryptedSharedPreferences.create(
            context.applicationContext,
            MetisProfileStorage.name("metis_phone_workspace"),
            MasterKey.Builder(context.applicationContext).setKeyScheme(MasterKey.KeyScheme.AES256_GCM).build(),
            EncryptedSharedPreferences.PrefKeyEncryptionScheme.AES256_SIV,
            EncryptedSharedPreferences.PrefValueEncryptionScheme.AES256_GCM,
        ).also { preferences = it }
    }

    private fun token(): String = Base64.encodeToString(ByteArray(32).also(random::nextBytes), Base64.URL_SAFE or Base64.NO_WRAP or Base64.NO_PADDING)

    @Synchronized
    private fun workspace(context: Context): JSONObject {
        val store = prefs(context)
        store.getString("workspace", null)?.let { return JSONObject(it) }
        val id = ByteArray(16).also(random::nextBytes).joinToString("") { "%02x".format(it.toInt() and 255) }
        val workspace = JSONObject().put("workspaceId", id).put("encryptKey", token())
        check(store.edit().putString("workspace", workspace.toString()).commit())
        return workspace
    }

    @Synchronized
    private fun files(context: Context, workspaceId: String): PhoneWorkspaceFiles {
        require(workspaceId.matches(Regex("[a-f0-9]{32}")))
        val root = File(File(context.noBackupFilesDir, MetisProfileStorage.name("wifi-hub-files")), workspaceId)
        return workspaceFiles.getOrPut(root) { PhoneWorkspaceFiles(root, workspaceId) }
    }

    private fun hostKey(id: String): String {
        require(id.matches(Regex("[a-f0-9]{64}")))
        return "host:$id"
    }

    fun hosts(context: Context): JSONArray {
        if (Build.VERSION.SDK_INT < 28) return JSONArray()
        val hosts = prefs(context).all.filterKeys { it.startsWith("host:") }.values.mapNotNull {
            runCatching { JSONObject(it as String) }.getOrNull()
        }.filterNot {
            it.optBoolean("disabled") || it.has("scope") ||
                !it.optString("profile", MetisProfileStorage.active).equals(MetisProfileStorage.active, ignoreCase = true)
        }.sortedBy { it.optString("label") }
        return JSONArray(hosts.map { JSONObject().put("id", it.getString("id")).put("label", it.getString("label"))
            .put("deviceId", it.optString("deviceId", it.getString("id"))) })
    }

    private fun post(client: OkHttpClient, url: String, endpoint: String, authorization: String, payload: JSONObject): JSONObject {
        val request = Request.Builder().url(MetisWifiTrust.checkedUrl(url) + "metis-relay/$endpoint")
            .header("Authorization", authorization).post(payload.toString().toRequestBody(jsonType)).build()
        client.newCall(request).execute().use { response ->
            if (response.code >= 500) throw IOException("Windows workspace unavailable (${response.code}).")
            check(response.isSuccessful) { "The Windows workspace connection was rejected (${response.code})." }
            return JSONObject(response.body?.string() ?: "{}")
        }
    }

    private fun client(ca: String): OkHttpClient = MetisWifiTrust.client(
        OkHttpClient.Builder().connectTimeout(5, TimeUnit.SECONDS).readTimeout(8, TimeUnit.SECONDS)
            .writeTimeout(30, TimeUnit.SECONDS).build(), ca,
    )

    /** Register an explicitly QR-paired PC. Its DAV path is distinct from its legacy store. */
    fun connect(context: Context, host: JSONObject): JSObject {
        require(!host.has("scope")) { "This selective sync target is not ready." }
        val id = host.getString("id")
        val store = prefs(context)
        val previous = store.getString(hostKey(id), null)?.let(::JSONObject)?.takeUnless { !it.has("scope") && it.optBoolean("disabled") }
        require(previous?.has("scope") != true) { "This PC belongs to a selective sync target." }
        val profile = host.getString("profile")
        require(profile.equals(MetisProfileStorage.active, ignoreCase = true))
        val url = MetisWifiTrust.checkedUrl(host.getString("url"))
        val ca = host.getString("ca")
        val password = host.getString("password")
        require(password.length in 32..128)
        val workspace = workspace(context)
        val workspaceId = workspace.getString("workspaceId")
        val remoteWorkspace = host.optString("workspaceId")
        check(remoteWorkspace.isEmpty() || remoteWorkspace == workspaceId) { "This Windows profile already belongs to another phone workspace." }
        val relaySecret = previous?.getString("relaySecret") ?: token()
        val saved = JSONObject().put("id", id).put("url", url).put("ca", ca).put("password", password)
            .put("deviceId", host.optString("deviceId", id))
            .put("profile", profile).put("relaySecret", relaySecret)
            .put("label", previous?.optString("label")?.takeIf { it.isNotBlank() } ?: host.optString("label").trim().take(80).takeIf { it.isNotEmpty() } ?: "PC ${id.take(8)}")
        MetisWifiTrust.verify(url, ca, id)
        // Persist the relay token before registering it remotely so an interrupted setup can be retried.
        check(store.edit().putString(hostKey(id), saved.toString()).commit())
        val client = client(ca)
        val authorization = "Basic " + Base64.encodeToString("metis:$password".toByteArray(), Base64.NO_WRAP)
        val registration = JSONObject(workspace.toString()).put("relaySecret", relaySecret).put("profile", profile)
            .put("phoneDeviceId", MetisProfileStorage.wifiDeviceId(context))
        val response = post(client, url, "register", authorization, registration)
        check(response.getString("workspaceId") == workspaceId)
        check(response.getString("encryptKey") == workspace.getString("encryptKey"))
        MetisWifiTrust.saveVerified(context, url, ca, id)
        val canonical = files(context.applicationContext, workspaceId)
        startRelay(id, client, url, relaySecret, canonical)
        return JSObject().put("v", 1).put("id", id).put("url", url).put("ca", ca)
            .put("deviceId", saved.getString("deviceId"))
            .put("userName", "metis").put("password", password).put("encryptKey", workspace.getString("encryptKey"))
            .put("profile", profile).put("workspaceId", workspaceId).put("hubSupported", true)
    }

    /** Provision the dedicated mailbox without joining the full-profile DAV workspace. */
    @Synchronized
    fun connectScoped(context: Context, host: JSONObject, targetScope: JSONObject, bootstrapSource: String): JSObject {
        require(bootstrapSource == "phone" || bootstrapSource == "pc")
        val id = host.getString("id")
        val targetId = targetScope.getString("targetId")
        require(targetId.matches(Regex("[a-f0-9]{32}")))
        require(targetScope.getLong("revision") in 1..9007199254740991L)
        val profile = host.getString("profile")
        require(profile.equals(MetisProfileStorage.active, ignoreCase = true))
        val store = prefs(context)
        val previous = store.getString(hostKey(id), null)?.let(::JSONObject)
        require(previous == null || previous.has("scope")) { "This host already belongs to the full workspace." }
        if (previous != null) {
            val old = previous.getJSONObject("scope")
            require(sameTargetScope(old, targetScope))
            require(previous.optString("bootstrapSource", "phone") == bootstrapSource)
        }
        val remoteWorkspace = host.optString("workspaceId")
        require(remoteWorkspace.isEmpty() || remoteWorkspace == targetId)
        require(!host.has("scope") || previous?.has("bootstrapPassword") == true)
        val url = MetisWifiTrust.checkedUrl(host.getString("url"))
        val ca = host.getString("ca")
        MetisWifiTrust.verifyIdentity(ca, id)
        val bootstrapPassword = previous?.getString("bootstrapPassword") ?: host.getString("password")
        require(bootstrapPassword.length in 32..128)
        val relaySecret = previous?.getString("relaySecret") ?: token()
        val encryptKey = previous?.optString("encryptKey")?.takeIf { it.isNotEmpty() } ?: token()
        val saved = JSONObject().put("id", id).put("url", url).put("ca", ca).put("profile", profile)
            .put("deviceId", host.optString("deviceId", id))
            .put("bootstrapPassword", bootstrapPassword).put("relaySecret", relaySecret).put("encryptKey", encryptKey)
            .put("scope", targetScope)
            .put("label", previous?.optString("label")?.takeIf { it.isNotBlank() } ?: host.optString("label").trim().take(80).takeIf { it.isNotEmpty() } ?: targetScope.getString("name"))
            .put("bootstrapSource", bootstrapSource)
        check(store.edit().putString(hostKey(id), saved.toString()).commit())
        val authorization = "Basic " + Base64.encodeToString("metis:$bootstrapPassword".toByteArray(), Base64.NO_WRAP)
        val registration = JSONObject().put("profile", profile).put("workspaceId", targetId).put("scope", targetScope)
            .put("phoneDeviceId", MetisProfileStorage.wifiDeviceId(context))
            .put("relaySecret", relaySecret).put("encryptKey", encryptKey).put("bootstrapSource", bootstrapSource)
        val response = post(client(ca), url, "register", authorization, registration)
        check(response.getString("workspaceId") == targetId && response.getBoolean("scopeTransportSupported"))
        val registeredScope = response.getJSONObject("scope")
        check(sameTargetScope(registeredScope, targetScope))
        check(response.optString("bootstrapSource", "phone") == bootstrapSource)
        saved.put("scope", registeredScope).put("relaySecret", response.getString("relaySecret"))
            .put("encryptKey", response.getString("encryptKey")).put("registered", true)
        check(store.edit().putString(hostKey(id), saved.toString()).commit())
        return scopedConnection(saved)
    }

    private fun scopedConnection(saved: JSONObject): JSObject = JSObject().put("hostId", saved.getString("id"))
        .put("scope", saved.getJSONObject("scope")).put("targetKey", saved.getString("encryptKey"))
        .put("bootstrapSource", saved.optString("bootstrapSource", "phone"))

    fun scopedHosts(context: Context): JSONArray {
        if (Build.VERSION.SDK_INT < 28) return JSONArray()
        val hosts = prefs(context).all.filterKeys { it.startsWith("host:") }.values.mapNotNull {
            runCatching { JSONObject(it as String) }.getOrNull()
        }.filter {
            it.has("scope") && it.optBoolean("registered") && !it.optBoolean("disabled") &&
                it.optString("profile", MetisProfileStorage.active).equals(MetisProfileStorage.active, ignoreCase = true)
        }.sortedBy { it.optString("label") }
        return JSONArray(hosts.map {
            JSONObject()
                .put("id", it.getString("id"))
                .put("deviceId", it.optString("deviceId", it.getString("id")))
                .put("label", it.optString("label"))
                .put("scope", it.getJSONObject("scope"))
                .put("bootstrapSource", it.optString("bootstrapSource", "phone"))
        })
    }

    @Synchronized
    fun reconnectScoped(context: Context, id: String): JSObject {
        val store = prefs(context)
        val saved = JSONObject(store.getString(hostKey(id), null) ?: error("Unknown target"))
        check(saved.has("scope") && saved.optBoolean("registered") && !saved.optBoolean("disabled"))
        check(saved.getString("profile").equals(MetisProfileStorage.active, ignoreCase = true))
        val url = MetisWifiTrust.discoverAddress(id, saved.getString("url")) ?: saved.getString("url")
        val checked = MetisWifiTrust.checkedUrl(url)
        saved.put("url", checked)
        check(store.edit().putString(hostKey(id), saved.toString()).commit())
        val connection = scopedConnection(saved)
        val localScope = saved.getJSONObject("scope")
        // Check if the PC revised the scope; return pendingScope without mutating stored revision
        // until the web layer confirms no local delivery is pending.
        runCatching {
            val req = Request.Builder().url(checked + "metis-relay/status")
                .header("Authorization", "Bearer ${saved.getString("relaySecret")}").get().build()
            client(saved.getString("ca")).newCall(req).execute().use { response ->
                val rawBody = response.body?.string() ?: "{}"
                if (response.isSuccessful) {
                    val status = JSONObject(rawBody)
                    if (status.optBoolean("revoked")) {
                        connection.put("revoked", true)
                    } else {
                        val remoteScope = status.optJSONObject("scope")
                        if (
                            remoteScope != null &&
                            remoteScope.getString("targetId") == localScope.getString("targetId") &&
                            remoteScope.getLong("revision") > localScope.getLong("revision")
                        ) {
                            connection.put("pendingScope", remoteScope)
                            status.optJSONObject("previousScope")?.let {
                                connection.put("previousScope", it)
                            }
                        }
                    }
                } else if (response.code == 403 || response.code == 404) {
                    val err = runCatching { JSONObject(rawBody) }.getOrNull()
                    if (err?.optBoolean("revoked") == true) {
                        connection.put("revoked", true)
                    }
                }
            }
        }
        return connection
    }

    /** Request a scope revision on the remote PC host using this target's isolated Bearer token. */
    @Synchronized
    fun reviseScopedOnHost(context: Context, id: String, nextScope: JSONObject): JSObject {
        val store = prefs(context)
        val saved = JSONObject(store.getString(hostKey(id), null) ?: error("Unknown target"))
        check(saved.has("scope") && saved.optBoolean("registered") && !saved.optBoolean("disabled"))
        check(saved.getString("profile").equals(MetisProfileStorage.active, ignoreCase = true))
        val current = saved.getJSONObject("scope")
        require(nextScope.getString("targetId") == current.getString("targetId"))
        require(nextScope.getLong("revision") == current.getLong("revision") + 1)
        val url = MetisWifiTrust.discoverAddress(id, saved.getString("url")) ?: saved.getString("url")
        val checked = MetisWifiTrust.checkedUrl(url)
        val payload = JSONObject().put("scope", nextScope).toString().toRequestBody(jsonType)
        val req = Request.Builder().url(checked + "metis-relay/revise")
            .header("Authorization", "Bearer ${saved.getString("relaySecret")}")
            .post(payload).build()
        client(saved.getString("ca")).newCall(req).execute().use { response ->
            val raw = response.body?.string() ?: "{}"
            check(response.isSuccessful) { "Scope update rejected (${response.code})" }
            val result = JSONObject(raw)
            val updatedScope = result.getJSONObject("scope")
            require(updatedScope.getString("targetId") == current.getString("targetId"))
            require(updatedScope.getLong("revision") == nextScope.getLong("revision"))
            val out = JSObject().put("scope", updatedScope)
            result.optJSONObject("previousScope")?.let { out.put("previousScope", it) }
            return out
        }
    }

    @Synchronized
    fun acceptScopedRevision(context: Context, id: String, nextScope: JSONObject): JSObject {
        val store = prefs(context)
        val saved = JSONObject(store.getString(hostKey(id), null) ?: error("Unknown target"))
        check(saved.has("scope") && saved.optBoolean("registered") && !saved.optBoolean("disabled"))
        check(saved.getString("profile").equals(MetisProfileStorage.active, ignoreCase = true))
        val current = saved.getJSONObject("scope")
        require(nextScope.getString("targetId") == current.getString("targetId"))
        require(nextScope.getLong("revision") > current.getLong("revision"))
        saved.put("scope", nextScope)
        check(store.edit().putString(hostKey(id), saved.toString()).commit())
        return scopedConnection(saved)
    }

    private fun sameTargetScope(left: JSONObject, right: JSONObject): Boolean {
        fun ids(scope: JSONObject, key: String): List<String> {
            val values = scope.getJSONArray(key)
            return (0 until values.length()).map { values.getString(it) }.sorted()
        }
        return left.getString("targetId") == right.getString("targetId") &&
            left.getLong("revision") == right.getLong("revision") &&
            left.getString("name").trim() == right.getString("name").trim() &&
            ids(left, "projectIds") == ids(right, "projectIds") && ids(left, "pluginIds") == ids(right, "pluginIds")
    }

    /** Only the four phone mailbox operations are exposed, with each saved host's pinned CA. */
    fun scopedDeliveryRequest(context: Context, request: JSONObject): JSObject {
        val id = request.getString("hostId")
        val stored = JSONObject(prefs(context).getString(hostKey(id), null) ?: error("Unknown target"))
        check(!stored.optBoolean("disabled") && stored.has("scope"))
        check(!MetisProfileStorage.switching && stored.getString("profile").equals(MetisProfileStorage.active, ignoreCase = true))
        val targetScope = stored.getJSONObject("scope")
        val targetId = request.getString("targetId")
        val revision = request.getLong("revision")
        require(targetId == targetScope.getString("targetId") && revision == targetScope.getLong("revision"))
        val route = request.getString("route")
        val method = when (route) {
            "phone-to-pc/message" -> "PUT"
            "phone-to-pc/ack", "pc-to-phone/message" -> "GET"
            "pc-to-phone/ack" -> "POST"
            "bootstrap/message" -> if (stored.optString("bootstrapSource", "phone") == "phone") "PUT" else "GET"
            "bootstrap/ack" -> if (stored.optString("bootstrapSource", "phone") == "phone") "GET" else "POST"
            else -> error("Invalid delivery route")
        }
        val url = MetisWifiTrust.checkedUrl(stored.getString("url")) + "metis-scoped/$targetId/$revision/$route"
        val body = if (method == "GET") null else request.getString("body").toRequestBody(jsonType)
        // The relay binds the phone token to its role for both messages and acknowledgements.
        val auth = "Bearer ${stored.getString("relaySecret")}"
        val httpRequest = Request.Builder().url(url).header("Authorization", auth)
            .method(method, body).build()
        client(stored.getString("ca")).newCall(httpRequest).execute().use { response ->
            return JSObject().put("status", response.code).put("data", response.body?.string() ?: "")
        }
    }

    fun reconnect(context: Context, id: String): JSObject {
        val saved = JSONObject(prefs(context).getString(hostKey(id), null) ?: error("Unknown paired PC"))
        check(!saved.optBoolean("disabled")) { "Scan the PC's QR code to reconnect it." }
        val url = MetisWifiTrust.discoverAddress(id, saved.getString("url")) ?: error("Windows PC was not found")
        saved.put("url", url)
        return connect(context, saved)
    }

    @Synchronized
    fun rename(context: Context, id: String, name: String) {
        val trimmed = name.trim()
        require(trimmed.isNotEmpty() && trimmed.length <= 80)
        val store = prefs(context)
        val saved = JSONObject(store.getString(hostKey(id), null) ?: error("Unknown paired PC"))
        saved.put("label", trimmed)
        check(store.edit().putString(hostKey(id), saved.toString()).commit())
    }

    @Synchronized
    fun disconnect(context: Context, id: String) {
        val store = prefs(context)
        val saved = JSONObject(store.getString(hostKey(id), null) ?: error("Unknown paired PC"))
        // Retain the encrypted registration token for a deliberate future QR re-pair.
        saved.put("disabled", true)
        check(store.edit().putString(hostKey(id), saved.toString()).commit())
        relays.remove(id)
    }

    @Synchronized
    fun pauseDevice(context: Context, deviceId: String) {
        val store = prefs(context)
        relays.ids().forEach { id ->
            val saved = store.getString(hostKey(id), null)?.let(::JSONObject)
            if (saved?.optString("deviceId", id) == deviceId) relays.remove(id)
        }
    }

    @Synchronized
    fun stopAllRelays() {
        relays.pause()
    }

    fun onForeground() {
        if (!MetisProfileStorage.switching) relays.resume()
    }

    @Synchronized
    private fun startRelay(id: String, client: OkHttpClient, url: String, secret: String, files: PhoneWorkspaceFiles) {
        relays.connect(id) { launchRelay(client, url, secret, files) }
    }

    private fun launchRelay(client: OkHttpClient, url: String, secret: String, files: PhoneWorkspaceFiles): () -> Unit {
        val job = scope.launch {
            val auth = "Bearer $secret"
            var retryDelay = 1000L
            while (isActive && !MetisProfileStorage.switching) {
                try {
                    val request = post(client, url, "poll", auth, JSONObject())
                    retryDelay = 1000L
                    if (!request.has("id")) continue
                    ensureActive()
                    val result = try {
                        val headers = request.getJSONObject("headers")
                        files.request(request.getString("method"), request.getString("path"),
                            headers.keys().asSequence().associateWith { headers.getString(it) },
                            Base64.decode(request.getString("body"), Base64.DEFAULT))
                    } catch (_: Exception) {
                        PhoneWorkspaceFiles.Result(500)
                    }
                    val completion = JSONObject().put("id", request.getString("id")).put("status", result.status)
                        .put("headers", JSONObject(result.headers)).put("body", Base64.encodeToString(result.body, Base64.NO_WRAP))
                    post(client, url, "complete", auth, completion)
                } catch (cancelled: CancellationException) {
                    throw cancelled
                } catch (_: IOException) {
                    delay(retryDelay)
                    retryDelay = (retryDelay * 2).coerceAtMost(15000L)
                } catch (_: Exception) {
                    // A rejected registration or invalid protocol response needs an explicit reconnect.
                    break
                }
            }
        }
        return {
            job.cancel()
            client.dispatcher.cancelAll()
            client.connectionPool.evictAll()
        }
    }
}
