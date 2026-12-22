package com.superproductivity.plugins.webdavhttp

import java.io.File
import java.nio.file.Files
import java.nio.file.StandardCopyOption
import java.security.MessageDigest
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import java.util.TimeZone

/** The single, durable WebDAV file store shared by all hosts paired to this workspace. */
internal class PhoneWorkspaceFiles(private val root: File, private val workspaceId: String) {
    data class Result(val status: Int, val headers: Map<String, String> = emptyMap(), val body: ByteArray = ByteArray(0))

    private val prefix = "/metis-hub/$workspaceId"
    private val safeSegment = Regex("[A-Za-z0-9._~-]+")

    init {
        require(workspaceId.matches(Regex("[a-f0-9]{32}")))
        check(root.isDirectory || root.mkdirs())
    }

    private fun resolve(path: String): File? {
        if (path == prefix || path == "$prefix/") return root
        if (!path.startsWith("$prefix/")) return null
        val segments = path.removePrefix("$prefix/").trimEnd('/').split('/')
        if (segments.any { it == "." || it == ".." || !safeSegment.matches(it) }) return null
        val file = File(root, segments.joinToString("/"))
        if (!file.canonicalPath.startsWith(root.canonicalPath + File.separator)) return null
        return file
    }

    private fun etag(file: File): String {
        val digest = MessageDigest.getInstance("SHA-256")
        file.inputStream().use { source ->
            val buffer = ByteArray(8192)
            while (true) {
                val count = source.read(buffer)
                if (count < 0) break
                digest.update(buffer, 0, count)
            }
        }
        return "\"" + digest.digest().joinToString("") { "%02x".format(it.toInt() and 255) } + "\""
    }

    private fun modified(file: File): String = SimpleDateFormat("EEE, dd MMM yyyy HH:mm:ss 'GMT'", Locale.US)
        .apply { timeZone = TimeZone.getTimeZone("GMT") }.format(Date(file.lastModified()))

    private fun properties(file: File): String {
        val relative = file.relativeTo(root).invariantSeparatorsPath
        val href = if (relative.isEmpty()) "$prefix/" else "$prefix/$relative" + if (file.isDirectory) "/" else ""
        val type = if (file.isDirectory) "<D:collection/>" else ""
        val tag = if (file.isFile) "<D:getetag>${etag(file)}</D:getetag>" else ""
        return "<D:response><D:href>$href</D:href><D:propstat><D:prop>" +
            "<D:displayname>${if (relative.isEmpty()) workspaceId else file.name}</D:displayname>" +
            "<D:resourcetype>$type</D:resourcetype><D:getcontentlength>${if (file.isFile) file.length() else 0}</D:getcontentlength>" +
            "<D:getlastmodified>${modified(file)}</D:getlastmodified>$tag" +
            "<D:getcontenttype>application/octet-stream</D:getcontenttype>" +
            "</D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>"
    }

    private fun precondition(file: File, headers: Map<String, String>): Boolean {
        val match = headers["if-match"].orEmpty()
        val noneMatch = headers["if-none-match"].orEmpty()
        if (match.isNotEmpty() && (!file.isFile || (match != "*" && match != etag(file)))) return false
        if (noneMatch == "*" && file.exists()) return false
        if (noneMatch.isNotEmpty() && file.isFile && noneMatch == etag(file)) return false
        return true
    }

    /** Reads and writes share one lock, making conditional updates real CAS. */
    @Synchronized
    fun request(method: String, path: String, headers: Map<String, String>, body: ByteArray): Result {
        val file = resolve(path) ?: return Result(403)
        if (body.size > MAX_BYTES) return Result(413)
        return when (method) {
            "GET", "HEAD" -> {
                if (!file.isFile) Result(404)
                else if (file.length() > MAX_BYTES) Result(413)
                else Result(200, mapOf("ETag" to etag(file), "Last-Modified" to modified(file), "Content-Type" to "application/octet-stream"),
                    if (method == "GET") file.readBytes() else ByteArray(0))
            }
            "PROPFIND" -> {
                if (!file.exists()) return Result(404)
                val depth = headers["depth"].orEmpty()
                if (depth != "0" && depth != "1" && depth.isNotEmpty()) return Result(403)
                val children = if (depth == "1" && file.isDirectory) file.listFiles()?.filter {
                    safeSegment.matches(it.name) && !it.name.startsWith(".metis-tmp-")
                }.orEmpty() else emptyList()
                val xml = "<?xml version=\"1.0\" encoding=\"utf-8\"?><D:multistatus xmlns:D=\"DAV:\">" +
                    (listOf(file) + children).joinToString("") { properties(it) } + "</D:multistatus>"
                Result(207, mapOf("Content-Type" to "application/xml; charset=utf-8", "DAV" to "1"), xml.toByteArray())
            }
            "MKCOL" -> {
                if (file.exists()) Result(405)
                else if (file.parentFile?.isDirectory != true) Result(409)
                else if (body.isNotEmpty()) Result(400)
                else if (file.mkdir()) Result(201) else Result(500)
            }
            "PUT" -> {
                if (file == root || file.isDirectory || file.parentFile?.isDirectory != true) return Result(409)
                if (!precondition(file, headers)) return Result(412)
                val existed = file.exists()
                val temporary = File.createTempFile(".metis-tmp-", ".part", file.parentFile)
                try {
                    temporary.outputStream().use { output -> output.write(body); output.fd.sync() }
                    Files.move(temporary.toPath(), file.toPath(), StandardCopyOption.ATOMIC_MOVE, StandardCopyOption.REPLACE_EXISTING)
                    Result(if (existed) 204 else 201, mapOf("ETag" to etag(file)))
                } finally {
                    temporary.delete()
                }
            }
            "DELETE" -> {
                if (!file.exists()) Result(404)
                else if (file == root || file.isDirectory) Result(403)
                else if (!precondition(file, headers)) Result(412)
                else if (file.delete()) Result(204) else Result(500)
            }
            else -> Result(405)
        }
    }

    companion object {
        private const val MAX_BYTES = 110 * 1024 * 1024
    }
}
