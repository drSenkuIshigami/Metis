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
import java.security.SecureRandom
import java.util.concurrent.TimeUnit

/** One canonical encrypted sync-file workspace per local Android profile. */
internal object MetisPhoneWorkspace {
    private val random = SecureRandom()
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private val jsonType = "application/json".toMediaType()
    private var preferences: SharedPreferences? = null
    private val workspaceFiles = mutableMapOf<File, PhoneWorkspaceFiles>()
    @Volatile private var foreground = false
    private data class RelaySession(val job: Job, val client: OkHttpClient)
    private val relayJobs = mutableMapOf<String, RelaySession>()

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
        }.filterNot { it.optBoolean("disabled") }.sortedBy { it.optString("label") }
        return JSONArray(hosts.map { JSONObject().put("id", it.getString("id")).put("label", it.getString("label")) })
    }

    private fun post(client: OkHttpClient, url: String, endpoint: String, authorization: String, payload: JSONObject): JSONObject {
        val request = Request.Builder().url(MetisWifiTrust.checkedUrl(url) + "metis-relay/$endpoint")
            .header("Authorization", authorization).post(payload.toString().toRequestBody(jsonType)).build()
        client.newCall(request).execute().use { response ->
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
        val previous = store.getString(hostKey(id), null)?.let(::JSONObject)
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
            .put("profile", profile).put("relaySecret", relaySecret)
            .put("label", previous?.optString("label") ?: host.optString("label", "PC ${id.take(8)}"))
        MetisWifiTrust.verify(url, ca, id)
        // Persist the relay token before registering it remotely so an interrupted setup can be retried.
        check(store.edit().putString(hostKey(id), saved.toString()).commit())
        val client = client(ca)
        val authorization = "Basic " + Base64.encodeToString("metis:$password".toByteArray(), Base64.NO_WRAP)
        val registration = JSONObject(workspace.toString()).put("relaySecret", relaySecret).put("profile", profile)
        val response = post(client, url, "register", authorization, registration)
        check(response.getString("workspaceId") == workspaceId)
        check(response.getString("encryptKey") == workspace.getString("encryptKey"))
        MetisWifiTrust.saveVerified(context, url, ca, id)
        val canonical = files(context.applicationContext, workspaceId)
        startRelay(id, client, url, relaySecret, canonical)
        return JSObject().put("v", 1).put("id", id).put("url", url).put("ca", ca)
            .put("userName", "metis").put("password", password).put("encryptKey", workspace.getString("encryptKey"))
            .put("profile", profile).put("workspaceId", workspaceId).put("hubSupported", true)
    }

    fun reconnect(context: Context, id: String): JSObject {
        val saved = JSONObject(prefs(context).getString(hostKey(id), null) ?: error("Unknown paired PC"))
        check(!saved.optBoolean("disabled")) { "Scan the PC's QR code to reconnect it." }
        val url = MetisWifiTrust.discoverAddress(id, saved.getString("url")) ?: error("Windows PC was not found")
        saved.put("url", url)
        return connect(context, saved)
    }

    fun rename(context: Context, id: String, name: String) {
        require(name.isNotBlank() && name.length <= 60)
        val store = prefs(context)
        val saved = JSONObject(store.getString(hostKey(id), null) ?: error("Unknown paired PC"))
        saved.put("label", name)
        check(store.edit().putString(hostKey(id), saved.toString()).commit())
    }

    @Synchronized
    fun disconnect(context: Context, id: String) {
        val store = prefs(context)
        val saved = JSONObject(store.getString(hostKey(id), null) ?: error("Unknown paired PC"))
        // Retain the encrypted registration token for a deliberate future QR re-pair.
        saved.put("disabled", true)
        check(store.edit().putString(hostKey(id), saved.toString()).commit())
        stopRelay(id)
    }

    private fun stopRelay(id: String) {
        relayJobs.remove(id)?.let {
            it.job.cancel()
            it.client.dispatcher.cancelAll()
            it.client.connectionPool.evictAll()
        }
    }

    @Synchronized
    fun stopAllRelays() {
        foreground = false
        relayJobs.keys.toList().forEach(::stopRelay)
    }

    fun onForeground() {
        foreground = true
    }

    @Synchronized
    private fun startRelay(id: String, client: OkHttpClient, url: String, secret: String, files: PhoneWorkspaceFiles) {
        stopRelay(id)
        check(foreground) { "Keep Metis open while connecting the phone workspace." }
        val job = scope.launch {
            val auth = "Bearer $secret"
            var failures = 0
            while (isActive && failures < 5 && !MetisProfileStorage.switching) {
                try {
                    val request = post(client, url, "poll", auth, JSONObject())
                    failures = 0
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
                } catch (_: Exception) {
                    failures++
                    delay(1000)
                }
            }
        }
        relayJobs[id] = RelaySession(job, client)
    }
}
