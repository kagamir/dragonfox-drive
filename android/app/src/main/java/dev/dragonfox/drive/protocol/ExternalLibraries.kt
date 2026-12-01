package dev.dragonfox.drive.protocol

import org.json.JSONArray
import org.json.JSONObject
import java.io.IOException
import java.io.InputStream
import java.io.OutputStream
import java.time.Instant
import java.util.UUID

data class ExternalLibrary(
    val name: String,
    val endpoint: String,
    val id: String = UUID.randomUUID().toString(),
    val protocol: String = "webdav",
    val mode: String = "direct",
    val username: String = "",
    val password: String = "",
    val bucket: String = "",
    val prefix: String = "",
    val region: String = "us-east-1",
    val accessKey: String = "",
    val secretKey: String = "",
    val revision: Long = 0,
    val fileCount: Int = 0,
) {
    override fun toString(): String = "ExternalLibrary($id)"
}

data class ExternalFile(
    val id: String, val name: String, val mime: String, val size: Long, val createdAt: String, val deleting: Boolean,
)

private const val collection = "/api/external-libraries"
private val libraryId = Regex("[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}")

private fun aad(id: String): ByteArray {
    require(libraryId.matches(id)) { "无效的外部库 ID" }
    return "dragonfox.external.v1:$id".toByteArray(Charsets.UTF_8)
}

private data class Catalog(val library: ExternalLibrary, val files: List<JSONObject>) {
    fun file(id: String): JSONObject =
        files.firstOrNull { it.getString("id") == id } ?: throw IOException("文件已变更，请刷新")
}

private fun chunks(size: Long): Int {
    require(size >= 0)
    val count = if (size == 0L) 1L else (size - 1) / externalChunkSize + 1
    require(count <= Int.MAX_VALUE) { "文件过大" }
    return count.toInt()
}

private fun JSONObject.fileInfo(): ExternalFile {
    val result = ExternalFile(getString("id"), getString("name"), getString("mime"), getLong("size"),
        getString("createdAt"), if (has("deleting")) getBoolean("deleting") else false)
    require(externalFileId.matches(result.id))
    chunks(result.size)
    require(WireCrypto.unb64(getString("key")).size == 32 && WireCrypto.unb64(getString("iv")).size == 12)
    return result
}

private fun ExternalLibrary.config(): JSONObject {
    require(name.isNotBlank() && mode in setOf("direct", "relay")) { "请填写外部库名称和传输方式" }
    externalUrl(this, "0".repeat(32), 0)
    return JSONObject().put("name", name).put("endpoint", endpoint).put("protocol", protocol).put("mode", mode).apply {
        if (protocol == "s3") {
            put("bucket", bucket).put("prefix", prefix).put("region", region)
            put("accessKeyId", accessKey).put("secretAccessKey", secretKey)
        } else {
            put("username", username).put("password", password)
        }
    }
}

private fun openCatalog(master: ByteArray, row: JSONObject): Catalog {
    val id = row.getString("id")
    val plain = WireCrypto.open(master, WireCrypto.unb64(row.getString("ciphertext")),
        WireCrypto.unb64(row.getString("nonce")), aad(id))
    val catalog = JSONObject(plain.toString(Charsets.UTF_8))
    require(catalog.getInt("version") == 1) { "不支持的外部库版本" }
    val config = catalog.getJSONObject("config")
    val array = catalog.getJSONArray("files")
    val files = List(array.length()) { array.getJSONObject(it) }
    val ids = mutableSetOf<String>()
    for (file in files) {
        require(ids.add(file.fileInfo().id)) { "重复的外部文件 ID" }
    }
    val settings = ExternalLibrary(
        id = id, revision = row.getLong("revision"), fileCount = files.size,
        name = config.getString("name"), endpoint = config.getString("endpoint"),
        protocol = config.getString("protocol"), mode = config.getString("mode"),
        bucket = config.optString("bucket"), region = config.optString("region").ifEmpty { "us-east-1" },
        prefix = config.optString("prefix"), accessKey = config.optString("accessKeyId"),
        secretKey = config.optString("secretAccessKey"), username = config.optString("username"),
        password = config.optString("password"),
    )
    require(settings.revision > 0 && settings.protocol in setOf("webdav", "s3") && settings.mode in setOf("direct", "relay"))
    return Catalog(settings, files)
}

private fun nextChunk(input: InputStream, buffer: ByteArray): Int {
    var filled = 0
    while (filled < buffer.size) {
        val amount = input.read(buffer, filled, buffer.size - filled)
        if (amount < 0) break
        if (amount == 0) throw IOException("无法读取源文件")
        filled += amount
    }
    return filled
}

/** Blocking account-scoped operations. Plaintext catalog fields and file keys stay on the client. */
class ExternalLibraries(private val client: DriveClient) {
    private val transport = ExternalTransport(client)
    private val master get() = WireCrypto.unb64(client.session.masterKey)

    private fun rows(): List<JSONObject> {
        val array = JSONArray(client.request("GET", collection).decodeToString())
        return List(array.length()) { array.getJSONObject(it) }
    }

    private fun catalog(id: String): Catalog {
        val row = rows().firstOrNull { it.getString("id") == id } ?: throw IOException("外部库已移除，请刷新")
        return openCatalog(master, row)
    }

    fun snapshot(): Map<ExternalLibrary, List<ExternalFile>> = rows().associate {
        val current = openCatalog(master, it)
        current.library to current.files.map { file -> file.fileInfo() }
    }

    private fun commit(library: ExternalLibrary, files: List<JSONObject>): Long {
        val data = JSONObject().put("version", 1).put("config", library.config()).put("files", JSONArray(files))
        val sealed = WireCrypto.seal(master, data.toString().toByteArray(Charsets.UTF_8), aad(library.id))
        val payload = JSONObject().put("expected_revision", library.revision)
            .put("nonce", WireCrypto.b64(sealed.iv)).put("ciphertext", WireCrypto.b64(sealed.bytes))
        return client.json("PUT", "$collection/${library.id}", payload).getLong("revision")
    }

    private fun requireRevision(expected: ExternalLibrary, actual: ExternalLibrary) {
        if (expected.revision != actual.revision) throw StatusException(409, "外部库已变更，请刷新后重试")
    }

    fun save(library: ExternalLibrary) {
        val previous = if (library.revision == 0L) null else catalog(library.id)
        if (previous != null) {
            val old = previous.library
            requireRevision(library, old)
            require(previous.files.isEmpty() || (old.endpoint == library.endpoint && old.protocol == library.protocol &&
                old.bucket == library.bucket && old.prefix == library.prefix)) { "有文件时不能更换存储位置" }
        }
        commit(library, previous?.files.orEmpty())
    }

    fun remove(library: ExternalLibrary) {
        val current = catalog(library.id)
        requireRevision(library, current.library)
        require(current.files.isEmpty()) { "请先删除外部库中的文件" }
        client.request("DELETE", "$collection/${library.id}?revision=${library.revision}")
    }

    fun upload(library: ExternalLibrary, name: String, mime: String, input: InputStream, checkActive: () -> Unit = {}) {
        require(name.isNotBlank()) { "缺少文件名" }
        val current = catalog(library.id)
        val id = WireCrypto.hex(WireCrypto.random(16))
        val key = WireCrypto.random(32)
        val iv = WireCrypto.random(12)
        val buffer = ByteArray(externalChunkSize)
        var count = 0
        var size = 0L
        var writingCatalog = false
        try {
            while (true) {
                checkActive()
                val length = nextChunk(input, buffer)
                if (length == 0 && count > 0) break
                require(count < Int.MAX_VALUE) { "文件过大" }
                val i = count++
                val plain = if (length == buffer.size) buffer else buffer.copyOf(length)
                val cipher = WireCrypto.chunk(key, iv, i, id, plain)
                transport.transfer(current.library, "PUT", id, i, cipher)
                size += length
                if (length < buffer.size) break
            }
            checkActive()
            val entry = JSONObject().put("id", id).put("name", name).put("mime", mime)
                // Reserve the field so marking deletion also fits in a full catalog.
                .put("size", size).put("createdAt", Instant.now().toString()).put("deleting", false)
                .put("key", WireCrypto.b64(key)).put("iv", WireCrypto.b64(iv))
            writingCatalog = true
            commit(current.library, current.files + entry)
        } catch (e: Exception) {
            // A lost acknowledgement can mean that the catalog already references these objects.
            if (!writingCatalog || (e is StatusException && e.status in 400..499)) {
                for (i in 0 until count) {
                    try { transport.transfer(current.library, "DELETE", id, i) }
                    catch (cleanup: Exception) { e.addSuppressed(cleanup); break }
                }
            }
            throw e
        }
    }

    fun download(library: ExternalLibrary, file: ExternalFile, output: OutputStream, checkActive: () -> Unit = {}) {
        val current = catalog(library.id)
        val row = current.file(file.id)
        val entry = row.fileInfo()
        require(!entry.deleting) { "文件正在删除" }
        val key = WireCrypto.unb64(row.getString("key"))
        val iv = WireCrypto.unb64(row.getString("iv"))
        for (i in 0 until chunks(entry.size)) {
            checkActive()
            val length = minOf(externalChunkSize.toLong(), entry.size - i.toLong() * externalChunkSize).toInt()
            val cipher = transport.transfer(current.library, "GET", entry.id, i, expectedBytes = length + 16)
            val plain = WireCrypto.openChunk(key, iv, i, entry.id, cipher)
            output.write(plain)
        }
    }

    fun delete(library: ExternalLibrary, file: ExternalFile) {
        val current = catalog(library.id)
        val row = current.file(file.id)
        val entry = row.fileInfo()
        val marked = if (entry.deleting) current.library else {
            row.put("deleting", true)
            current.library.copy(revision = commit(current.library, current.files))
        }
        for (i in 0 until chunks(entry.size)) transport.transfer(marked, "DELETE", entry.id, i)
        commit(marked, current.files.filter { it.getString("id") != entry.id })
    }
}
