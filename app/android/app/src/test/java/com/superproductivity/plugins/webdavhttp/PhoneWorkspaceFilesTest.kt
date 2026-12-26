package com.superproductivity.plugins.webdavhttp

import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test
import org.json.JSONObject
import org.json.JSONArray
import org.junit.rules.TemporaryFolder
import java.util.concurrent.CountDownLatch

class PhoneWorkspaceFilesTest {
    @Test fun `connection diagnostics expose the failed stage without network exception text`() {
        val error = java.net.SocketTimeoutException("sensitive URL")
        assertTrue(wifiFailureMessage(error, "Full-profile reconnect").contains("in time"))
        assertFalse(wifiFailureMessage(error, "Full-profile reconnect").contains("sensitive URL"))
        assertEquals("Registration rejected (409)", wifiFailureMessage(WifiConnectionFailure("Registration rejected (409)"), "Reconnect"))
    }
    @Test fun `removed full PC reuses its relay token but can pair selectively after detach`() {
        val record = JSONObject().put("relaySecret", "saved-token").put("disabled", true)
        assertEquals("saved-token", previousWifiPairing(record, scoped = false)?.getString("relaySecret"))
        assertNull(previousWifiPairing(record, scoped = true))
        record.put("disabled", false)
        val error = assertThrows(WifiConnectionFailure::class.java) { previousWifiPairing(record, scoped = true) }
        assertTrue(wifiFailureMessage(error, "Selected-project pairing").contains("Full-sync PCs"))
        val scoped = JSONObject().put("scope", JSONObject()).put("disabled", true)
        assertThrows(WifiConnectionFailure::class.java) { previousWifiPairing(scoped, scoped = false) }
        assertNull(previousWifiPairing(scoped, scoped = true))
    }
    @Test fun `failed scoped attempts allow a corrected offer and preserve identical retries`() {
        val offer = JSONObject().put("targetId", "a".repeat(32)).put("revision", 1)
            .put("name", "Work").put("projectIds", JSONArray().put("work")).put("pluginIds", JSONArray().put("habits"))
        val pending = JSONObject().put("scope", offer).put("bootstrapSource", "pc")
            .put("relaySecret", "saved-token")
        val corrected = JSONObject(offer.toString()).put("pluginIds", JSONArray())
        val newOffer = JSONObject(offer.toString()).put("targetId", "b".repeat(32))
        assertSame(pending, previousScopedPairing(pending, offer, "pc"))
        assertNull(previousScopedPairing(pending, corrected, "pc"))
        assertNull(previousScopedPairing(pending, newOffer, "pc"))
        pending.put("registered", true)
        assertThrows(WifiConnectionFailure::class.java) { previousScopedPairing(pending, corrected, "pc") }
        assertThrows(WifiConnectionFailure::class.java) { previousScopedPairing(pending, newOffer, "pc") }
        pending.put("disabled", true)
        assertNull(previousScopedPairing(pending, newOffer, "pc"))
    }
    @Test fun `paused relays resume once and removed devices stay disconnected`() {
        val sessions = ForegroundRelaySessions()
        val events = mutableListOf<String>()
        fun start(id: String): () -> Unit {
            events.add("start $id")
            return { events.add("stop $id") }
        }
        sessions.resume()
        sessions.connect("home") { start("home") }
        sessions.connect("office") { start("office") }
        sessions.pause()
        sessions.pause()
        sessions.remove("office")
        sessions.resume()
        sessions.resume()
        assertEquals(listOf("start home", "start office", "stop home", "stop office", "start home"), events)
        sessions.remove("home")
        sessions.pause()
        sessions.resume()
        assertTrue(sessions.ids().isEmpty())
        assertEquals("stop home", events.last())
    }
    @get:Rule val temporary = TemporaryFolder()
    private val workspace = "a".repeat(32)
    private val prefix = "/metis-hub/$workspace"
    private val path = "$prefix/sync-data.json"

    @Test fun `two hosts share durable files and stale writers cannot replace them`() {
        val root = temporary.newFolder()
        val store = PhoneWorkspaceFiles(root, workspace)
        assertEquals(201, store.request("PUT", path, mapOf("if-none-match" to "*"), "home".toByteArray()).status)
        val home = store.request("GET", path, emptyMap(), ByteArray(0))
        assertEquals("home", home.body.decodeToString())
        val revision = home.headers.getValue("ETag")
        assertEquals(204, store.request("PUT", path, mapOf("if-match" to revision), "office".toByteArray()).status)
        assertEquals(412, store.request("PUT", path, mapOf("if-match" to revision), "stale".toByteArray()).status)
        assertEquals(412, store.request("DELETE", path, mapOf("if-match" to revision), ByteArray(0)).status)
        val reopened = PhoneWorkspaceFiles(root, workspace)
        assertEquals("office", reopened.request("GET", path, emptyMap(), ByteArray(0)).body.decodeToString())
        assertTrue(reopened.request("PROPFIND", prefix, mapOf("depth" to "1"), ByteArray(0)).body.decodeToString().contains("sync-data.json"))
    }

    @Test fun `concurrent conditional writes allow one winner`() {
        val store = PhoneWorkspaceFiles(temporary.newFolder(), workspace)
        val initial = store.request("PUT", path, emptyMap(), "initial".toByteArray())
        val ready = CountDownLatch(1)
        val results = java.util.Collections.synchronizedList(mutableListOf<Int>())
        val threads = (1..2).map { index -> Thread {
            ready.await()
            results.add(store.request("PUT", path, mapOf("if-match" to initial.headers.getValue("ETag")), "update-$index".toByteArray()).status)
        }.apply { start() } }
        ready.countDown()
        threads.forEach { it.join() }
        assertEquals(listOf(204, 412), results.sorted())
    }

    @Test fun `other profile paths and traversal are rejected`() {
        val store = PhoneWorkspaceFiles(temporary.newFolder(), workspace)
        for (candidate in listOf("/metis-hub/${"b".repeat(32)}/sync-data.json", "$prefix/../secret", "$prefix/dir\\file", "/super-productivity/sync-data.json")) {
            assertEquals(403, store.request("PUT", candidate, emptyMap(), ByteArray(0)).status)
        }
    }

    @Test fun `target workspaces isolate data with identical file names`() {
        val root = temporary.newFolder()
        val secondId = "b".repeat(32)
        val first = PhoneWorkspaceFiles(java.io.File(root, workspace), workspace)
        val second = PhoneWorkspaceFiles(java.io.File(root, secondId), secondId)
        val secondPath = "/metis-hub/$secondId/sync-data.json"
        assertEquals(201, first.request("PUT", path, emptyMap(), "work".toByteArray()).status)
        assertEquals(201, second.request("PUT", secondPath, emptyMap(), "personal".toByteArray()).status)
        assertEquals(403, first.request("GET", secondPath, emptyMap(), ByteArray(0)).status)
        assertEquals(403, second.request("GET", path, emptyMap(), ByteArray(0)).status)
        assertEquals("work", first.request("GET", path, emptyMap(), ByteArray(0)).body.decodeToString())
        assertEquals("personal", second.request("GET", secondPath, emptyMap(), ByteArray(0)).body.decodeToString())
    }
}
