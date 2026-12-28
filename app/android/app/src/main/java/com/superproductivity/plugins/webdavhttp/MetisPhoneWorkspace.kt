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

/** A removed full pairing keeps its token for QR re-pairing, but does not reserve
 * the PC for full sync after Windows has detached the old workspace. */
internal fun previousWifiPairing(record: JSONObject?, scoped: Boolean): JSONObject? {
    if (record == null) return null
    val wasScoped = record.has("scope")
    if (scoped && record.optBoolean("disabled")) return null
    if (scoped != wasScoped) {
        throw WifiConnectionFailure(
            if (scoped) "This PC is still under Full-sync PCs. Remove it on Android, then scan the selected-project offer again."
            else "This PC belongs to a selected-project connection. Use its saved connection to sync."
        )
    }
    return record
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

/** Preserve the token for a retry after a lost response. An unfinished attempt
 * must not claim the PC when the user corrects the selection or scans a new offer. */
internal fun previousScopedPairing(record: JSONObject?, scope: JSONObject, source: String): JSONObject? {
    val previous = previousWifiPairing(record, scoped = true) ?: return null
    val matches = previous.optString("bootstrapSource", "phone") == source &&
        sameTargetScope(previous.getJSONObject("scope"), scope)
    if (matches) return previous
    if (!previous.optBoolean("registered")) return null
    throw WifiConnectionFailure(
        "This PC already has a selected-project connection. Sync or edit that connection, or remove it before pairing a new offer."
    )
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
            .put("deviceId", it.optString("deviceId", it.getString("id"))).put("url", it.getString("url")) })
    }

    /** Read-only reachability check. Never register, start the relay or replace the
     * active WebDAV configuration just to see which PC is available. */
    fun probe(context: Context, id: String, discover: Boolean): String? {
        val saved = JSONObject(prefs(context).getString(hostKey(id), null) ?: return null)
        if (saved.optBoolean("disabled") || !saved.getString("profile").equals(MetisProfileStorage.active, true)) return null
        val ca = saved.getString("ca")
        MetisWifiTrust.verifyIdentity(ca, id)
        val scoped = saved.has("scope")
        val auth = if (scoped) "Bearer " + saved.getString("relaySecret") else
            "Basic " + Base64.encodeToString(("metis:" + saved.getString("password")).toByteArray(), Base64.NO_WRAP)
        val expected = if (scoped) saved.getJSONObject("scope").getString("targetId")
            else JSONObject(prefs(context).getString("workspace", null) ?: return null).getString("workspaceId")
        val probe = client(ca).newBuilder().callTimeout(2, TimeUnit.SECONDS).build()
        fun verify(address: String): String? = runCatching {
            val url = MetisWifiTrust.checkedUrl(address)
            val request = Request.Builder().url(url + "metis-relay/status").header("Authorization", auth).get().build()
            probe.newCall(request).execute().use { response ->
                if (!response.isSuccessful) return@use null
                val status = JSONObject(response.body?.string() ?: return@use null)
                if (status.optBoolean("revoked") || status.optString("workspaceId") != expected ||
                    status.has("scope") != scoped) null else url
            }
        }.getOrNull()
        val savedUrl = saved.getString("url")
        verify(savedUrl)?.let { return it }
        if (!discover) return null
        val found = MetisWifiTrust.discoverAddress(id, null) ?: return null
        return if (found != savedUrl) verify(found) else null
    }

    private fun post(client: OkHttpClient, url: String, endpoint: String, authorization: String, payload: JSONObject): JSONObject {
        val request = Request.Builder().url(MetisWifiTrust.checkedUrl(url) + "metis-relay/$endpoint")
            .header("Authorization", authorization).post(payload.toString().toRequestBody(jsonType)).build()
        client.newCall(request).execute().use { response ->
            if (response.code >= 500) throw IOException("Windows workspace unavailable (${response.code}).")
            if (!response.isSuccessful) throw WifiConnectionFailure(when (response.code) {
                403 -> "Windows rejected the pairing credentials (403). Scan the current QR code."
                409 -> "Windows rejected the workspace registration (409). Check the selected profile and pairing mode."
                else -> "Windows rejected the workspace request (HTTP ${response.code})."
            })
            return JSONObject(response.body?.string() ?: "{}")
        }
    }

    private fun client(ca: String): OkHttpClient = MetisWifiTrust.client(
        OkHttpClient.Builder().connectTimeout(10, TimeUnit.SECONDS).readTimeout(10, TimeUnit.SECONDS)
            .writeTimeout(30, TimeUnit.SECONDS).build(), ca,
    )

    /** Register an explicitly QR-paired PC. Its DAV path is distinct from its legacy store. */
    fun connect(context: Context, host: JSONObject): JSObject {
        require(!host.has("scope")) { "This selective sync target is not ready." }
        val id = host.getString("id")
        val store = prefs(context)
        val previous = previousWifiPairing(store.getString(hostKey(id), null)?.let(::JSONObject), scoped = false)
        val profile = host.getString("profile")
        require(profile.equals(MetisProfileStorage.active, ignoreCase = true))
        val url = MetisWifiTrust.checkedUrl(host.getString("url"))
        val ca = host.getString("ca")
        val password = host.getString("password")
        require(password.length in 32..128)
        val workspace = workspace(context)
        val workspaceId = workspace.getString("workspaceId")
        val remoteWorkspace = host.optString("workspaceId")
        if (remoteWorkspace.isNotEmpty() && remoteWorkspace != workspaceId)
            throw WifiConnectionFailure("This Windows profile already belongs to another phone workspace.")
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
        if (bootstrapSource != "phone" && bootstrapSource != "pc")
            throw WifiConnectionFailure("The project offer has an invalid source. Create a new offer on Windows.")
        val id = host.getString("id")
        val targetId = targetScope.getString("targetId")
        if (!targetId.matches(Regex("[a-f0-9]{32}")) || targetScope.getLong("revision") !in 1..9007199254740991L)
            throw WifiConnectionFailure("The project offer is invalid. Create a new offer on Windows.")
        val profile = host.getString("profile")
        if (!profile.equals(MetisProfileStorage.active, ignoreCase = true))
            throw WifiConnectionFailure("Select the matching profile on Windows and Android before pairing.")
        val store = prefs(context)
        val savedRecord = store.getString(hostKey(id), null)?.let(::JSONObject)
        val replacing = savedRecord?.has("scope") == true && savedRecord.optBoolean("registered") &&
            !savedRecord.optBoolean("disabled") && savedRecord.getJSONObject("scope").getString("targetId") != targetId
        if (replacing && !reconnectScoped(context, id, host.getString("url")).optBoolean("revoked")) {
            throw WifiConnectionFailure("This PC already has an active selection. Edit or remove it before pairing again.")
        }
        val previous = previousScopedPairing(if (replacing) null else savedRecord, targetScope, bootstrapSource)
        val remoteWorkspace = host.optString("workspaceId")
        if (remoteWorkspace.isNotEmpty() && remoteWorkspace != targetId)
            throw WifiConnectionFailure("Windows is paired to a different workspace. Scan a new project offer.")
        if (host.has("scope") && previous?.has("bootstrapPassword") != true)
            throw WifiConnectionFailure("This target needs its original pairing. Create a new offer on Windows.")
        val url = MetisWifiTrust.checkedUrl(host.getString("url"))
        val ca = host.getString("ca")
        MetisWifiTrust.verifyIdentity(ca, id)
        val bootstrapPassword = previous?.getString("bootstrapPassword") ?: host.getString("password")
        if (bootstrapPassword.length !in 32..128)
            throw WifiConnectionFailure("The pairing credential is invalid. Scan the current Windows QR code.")
        val relaySecret = previous?.getString("relaySecret") ?: token()
        val encryptKey = previous?.optString("encryptKey")?.takeIf { it.isNotEmpty() } ?: token()
        val saved = JSONObject().put("id", id).put("url", url).put("ca", ca).put("profile", profile)
            .put("deviceId", host.optString("deviceId", id))
            .put("bootstrapPassword", bootstrapPassword).put("relaySecret", relaySecret).put("encryptKey", encryptKey)
            .put("scope", targetScope)
            .put("label", previous?.optString("label")?.takeIf { it.isNotBlank() } ?: host.optString("label").trim().take(80).takeIf { it.isNotEmpty() } ?: targetScope.getString("name"))
            .put("bootstrapSource", bootstrapSource)
        if (!replacing && previous?.optBoolean("registered") != true) {
            check(store.edit().putString(hostKey(id), saved.toString()).commit())
        }
        val authorization = "Basic " + Base64.encodeToString("metis:$bootstrapPassword".toByteArray(), Base64.NO_WRAP)
        val registration = JSONObject().put("profile", profile).put("workspaceId", targetId).put("scope", targetScope)
            .put("phoneDeviceId", MetisProfileStorage.wifiDeviceId(context))
            .put("relaySecret", relaySecret).put("encryptKey", encryptKey).put("bootstrapSource", bootstrapSource)
        val response = post(client(ca), url, "register", authorization, registration)
        if (response.optString("workspaceId") != targetId || !response.optBoolean("scopeTransportSupported"))
            throw WifiConnectionFailure("Windows returned a different target. Scan the current project offer.")
        val registeredScope = response.getJSONObject("scope")
        if (!sameTargetScope(registeredScope, targetScope) || response.optString("bootstrapSource", "phone") != bootstrapSource)
            throw WifiConnectionFailure("Windows confirmed a different selection. Review the offer and pair again.")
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
                .put("url", it.getString("url"))
                .put("label", it.optString("label"))
                .put("scope", it.getJSONObject("scope"))
                .put("bootstrapSource", it.optString("bootstrapSource", "phone"))
        })
    }

    @Synchronized
    fun reconnectScoped(context: Context, id: String, scannedUrl: String? = null): JSObject {
        val store = prefs(context)
        val saved = JSONObject(store.getString(hostKey(id), null) ?: error("Unknown target"))
        check(saved.has("scope") && saved.optBoolean("registered") && !saved.optBoolean("disabled"))
        check(saved.getString("profile").equals(MetisProfileStorage.active, ignoreCase = true))
        val url = scannedUrl ?: MetisWifiTrust.discoverAddress(id, saved.getString("url")) ?: saved.getString("url")
        val checked = MetisWifiTrust.checkedUrl(url)
        MetisWifiTrust.verifyIdentity(saved.getString("ca"), id)
        val connection = scopedConnection(saved)
        val localScope = saved.getJSONObject("scope")
        // Check if the PC revised the scope; return pendingScope without mutating stored revision
        // until the web layer confirms no local delivery is pending.
        val req = Request.Builder().url(checked + "metis-relay/status")
            .header("Authorization", "Bearer ${saved.getString("relaySecret")}").get().build()
        client(saved.getString("ca")).newCall(req).execute().use { response ->
            val status = JSONObject(response.body?.string() ?: "{}")
            if (status.optBoolean("revoked")) return connection.put("revoked", true)
            check(response.isSuccessful)
            val remoteScope = status.getJSONObject("scope")
            check(remoteScope.getString("targetId") == localScope.getString("targetId"))
            if (remoteScope.getLong("revision") > localScope.getLong("revision")) {
                connection.put("pendingScope", remoteScope)
                status.optJSONObject("previousScope")?.let { connection.put("previousScope", it) }
            }
        }
        // Only remember a new address after the pinned host confirms the saved target.
        saved.put("url", checked)
        check(store.edit().putString(hostKey(id), saved.toString()).commit())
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

    fun reconnect(context: Context, id: String, scannedUrl: String? = null): JSObject {
        val saved = JSONObject(prefs(context).getString(hostKey(id), null) ?: error("Unknown paired PC"))
        check(!saved.optBoolean("disabled")) { "Scan the PC's QR code to reconnect it." }
        val url = scannedUrl ?: MetisWifiTrust.discoverAddress(id, saved.getString("url"))
            ?: throw WifiConnectionFailure("Windows PC was not found. Enter its address or scan its QR code.")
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
    fun hasActiveRelays(): Boolean = relays.ids().isNotEmpty()

    fun stopAllRelays(context: Context? = null, stopService: Boolean = true) {
        relays.pause()
        if (stopService && context != null) {
            com.superproductivity.superproductivity.service.MetisWifiRelayService.stop(context)
        }
    }

    fun onBackground(context: Context) {
        val keepAlive = com.superproductivity.superproductivity.service.ReminderReliabilityPrefs.isKeepWifiRelayAlive(context)
        if (keepAlive && !MetisProfileStorage.switching && relays.ids().isNotEmpty()) {
            com.superproductivity.superproductivity.service.MetisWifiRelayService.start(context)
            return
        }
        stopAllRelays(context)
    }

    fun onForeground(context: Context? = null) {
        if (context != null) {
            com.superproductivity.superproductivity.service.MetisWifiRelayService.stop(context)
        }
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
                    retryDelay = (retryDelay * 2).coerceAtMost(5000L)
                } catch (e: Exception) {
                    android.util.Log.w("MetisWifi", wifiFailureMessage(e, "Phone relay stopped"))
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
