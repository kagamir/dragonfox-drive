package dev.dragonfox.drive.protocol

import dev.dragonfox.drive.gallery.photoCaptureTime
import org.json.JSONArray
import org.json.JSONObject
import java.io.IOException
import java.io.InputStream
import java.io.OutputStream
import java.security.DigestInputStream
import java.security.MessageDigest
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
    val decoration: DecorationPolicy? = null,
    val folders: List<ExternalFolder> = emptyList(),
    val mountParentId: String? = null,
    val viewMode: FolderType = FolderType.AUTO,
    // Server-side mount state. The sealed catalog remains byte-for-byte intact.
    val disconnected: Boolean = false,
) {
    override fun toString(): String = "ExternalLibrary($id)"
}

data class ExternalFile(
    val id: String, val name: String, val mime: String, val size: Long, val createdAt: String, val deleting: Boolean,
    val parentId: String? = null,
    val bucketed: Boolean = false,
    val capturedAt: String? = null,
)

internal fun ExternalLibrary.moveGuard(): JSONObject =
    JSONObject().put("library_id", id).put("revision", revision)

private fun ExternalLibrary.sameStorage(other: ExternalLibrary) =
    id == other.id && endpoint == other.endpoint && protocol == other.protocol &&
        bucket == other.bucket && prefix == other.prefix

internal fun ExternalLibrary.requireSameStorage(other: ExternalLibrary) {
    if (!sameStorage(other)) throw StatusException(409, "外部存储位置已变更，请刷新后重试")
}

private const val collection = "/api/external-libraries"
private val uuidV4 = Regex("[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}")

private fun aad(id: String): ByteArray {
    require(uuidV4.matches(id)) { "无效的外部库 ID" }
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
        getString("createdAt"), if (has("deleting")) getBoolean("deleting") else false, externalParent(),
        bucketed = if (has("bucketed")) requireNotNull(get("bucketed") as? Boolean) else false,
        capturedAt = cloudTimestamp(optString("capturedAt")))
    require(externalFileId.matches(result.id))
    chunks(result.size)
    require(WireCrypto.unb64(getString("key")).size == 32 && WireCrypto.unb64(getString("iv")).size == 12)
    return result
}

private fun ExternalLibrary.config(): JSONObject {
    require(name.isNotBlank() && mode in setOf("direct", "relay")) { "请填写外部库名称和传输方式" }
    require(mountParentId == null || uuidV4.matches(mountParentId)) { "无效的挂载目录" }
    externalUrl(this, "0".repeat(32), 0)
    return JSONObject().put("name", name).put("endpoint", endpoint).put("protocol", protocol).put("mode", mode).apply {
        decoration?.let { put("decoration", it.toJson()) }
        mountParentId?.let { put("mountParentId", it) }
        viewMode.wire?.let { put("viewMode", it) }
        if (protocol == "s3") {
            put("bucket", bucket).put("prefix", prefix).put("region", region)
            put("accessKeyId", accessKey).put("secretAccessKey", secretKey)
        } else {
            put("username", username).put("password", password)
        }
    }
}

// A previous upload can still require v3 after the default policy changes.
private fun ExternalLibrary.needsDenseCatalog(files: List<JSONObject>) =
    decoration?.dense == true || files.any { it.optJSONObject("layout")?.readDense() == true }

// JSONObject.getLong also accepts strings and truncates fractional numbers.
// A catalog revision is an exact compare-and-swap token.
private fun JSONObject.revision(): Long = when (val value = opt("revision")) {
    is Int -> value.toLong()
    is Long -> value
    else -> null
}?.takeIf { it > 0 } ?: throw IOException("无效的外部库修订号")

private fun openCatalog(master: ByteArray, row: JSONObject): Catalog {
    val id = row.getString("id")
    val plain = WireCrypto.open(master, WireCrypto.unb64(row.getString("ciphertext")),
        WireCrypto.unb64(row.getString("nonce")), aad(id))
    val catalog = JSONObject(plain.toString(Charsets.UTF_8))
    val version = catalog.get("version")
    require(version is Number && version.toDouble() == version.toInt().toDouble() && version.toInt() in 1..5) {
        "不支持的外部库版本"
    }
    val config = catalog.getJSONObject("config")
    val mountParentId = if (config.has("mountParentId")) {
        requireNotNull(config.get("mountParentId") as? String).also { require(uuidV4.matches(it)) { "无效的挂载目录" } }
    } else null
    val array = catalog.getJSONArray("files")
    val files = List(array.length()) { array.getJSONObject(it) }
    val folders = readExternalFolders(catalog)
    if (version.toInt() < 5) {
        require(mountParentId == null && !config.has("viewMode") && config.optJSONObject("decoration")?.has("flat") != true &&
            folders.none { it.viewMode != FolderType.AUTO } && files.none { it.has("bucketed") }) {
            "挂载目录和物理布局设置需要外部库版本 5"
        }
    }
    val folderIds = folders.mapTo(mutableSetOf()) { it.id }
    val ids = mutableSetOf<String>()
    for (file in files) {
        val info = file.fileInfo()
        require(info.parentId == null || info.parentId in folderIds) { "文件夹不存在" }
        ExternalLayout.read(file, info.size)
        require(info.id !in folderIds && ids.add(info.id)) { "重复的外部文件 ID" }
    }
    val settings = ExternalLibrary(
        id = id, revision = row.revision(), fileCount = files.size,
        disconnected = if (row.has("disconnected")) requireNotNull(row.get("disconnected") as? Boolean) else false,
        name = config.getString("name"), endpoint = config.getString("endpoint"),
        protocol = config.getString("protocol"), mode = config.getString("mode"),
        bucket = config.optString("bucket"), region = config.optString("region").ifEmpty { "us-east-1" },
        prefix = config.optString("prefix"), accessKey = config.optString("accessKeyId"),
        secretKey = config.optString("secretAccessKey"), username = config.optString("username"),
        password = config.optString("password"), folders = folders, mountParentId = mountParentId,
        viewMode = config.externalViewMode(),
        decoration = if (config.has("decoration")) {
            DecorationPolicy.fromJson(config.getJSONObject("decoration"))
        } else null,
    )
    require(settings.protocol in setOf("webdav", "s3") && settings.mode in setOf("direct", "relay"))
    require(version.toInt() >= 3 || !settings.needsDenseCatalog(files)) { "稠密数据需要外部库版本 3 或更高" }
    require(version.toInt() >= 4 || settings.decoration?.customBounds != true) { "自定义整形范围需要外部库版本 4" }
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

    private fun rows(includeDisconnected: Boolean = false): JSONArray {
        val path = if (includeDisconnected) "$collection?include_disconnected=true" else collection
        return JSONArray(client.request("GET", path).decodeToString())
    }

    private fun catalog(id: String): Catalog {
        val all = rows()
        val row = (0 until all.length()).firstNotNullOfOrNull { i -> all.optJSONObject(i)?.takeIf { it.optString("id") == id } }
            ?: throw ExternalStorageException("GET", "library_missing")
        return openCatalog(master, row).also {
            if (it.library.disconnected) throw ExternalStorageException("GET", "library_missing")
        }
    }

    /** Browsing can report unavailable mounts individually. Never swallow a failed request. */
    fun snapshot(includeDisconnected: Boolean = false, skipUnreadable: (() -> Unit)? = null): Map<ExternalLibrary, List<ExternalFile>> = buildMap {
        val all = rows(includeDisconnected)
        val key = master
        for (i in 0 until all.length()) {
            val current = try {
                openCatalog(key, all.getJSONObject(i))
            } catch (error: Exception) {
                if (skipUnreadable == null || error is java.util.concurrent.CancellationException) throw error
                skipUnreadable()
                continue
            }
            if (includeDisconnected || !current.library.disconnected) {
                put(current.library, current.files.map { file -> file.fileInfo() })
            }
        }
    }

    private fun commit(library: ExternalLibrary, files: List<JSONObject>, destination: JSONObject? = null): Long {
        // Even the default policy now writes bucketed objects. Older clients
        // must never rewrite a mounted catalog or address those objects as flat.
        val data = JSONObject().put("version", 5).put("config", library.config()).put("files", JSONArray(files))
        if (library.folders.isNotEmpty()) data.put("folders", JSONArray(library.folders.map { it.json() }))
        val sealed = WireCrypto.seal(master, data.toString().toByteArray(Charsets.UTF_8), aad(library.id))
        val payload = JSONObject().put("expected_revision", library.revision)
            .put("nonce", WireCrypto.b64(sealed.iv)).put("ciphertext", WireCrypto.b64(sealed.bytes))
            .put("destination", destination)
        return client.json("PUT", "$collection/${library.id}", payload).getLong("revision")
    }

    private fun requireRevision(expected: ExternalLibrary, actual: ExternalLibrary) {
        if (expected.revision != actual.revision) throw StatusException(409, "外部库已变更，请刷新后重试")
    }

    fun testConnection(library: ExternalLibrary) {
        require(!library.disconnected)
        transport.testConnection(library)
    }

    fun save(library: ExternalLibrary) {
        require(!library.disconnected)
        val previous = if (library.revision == 0L) null else catalog(library.id)
        if (previous != null) {
            val old = previous.library
            requireRevision(library, old)
            require((previous.files.isEmpty() && old.folders.isEmpty()) || old.sameStorage(library)) { "有文件或文件夹时不能更换存储位置" }
        }
        // Changing credentials or policy must preserve the existing folder tree.
        commit(library.copy(folders = previous?.library?.folders.orEmpty()), previous?.files.orEmpty())
    }

    /** Do not probe the provider or delete its objects, even for an empty library.
     * A legacy server that rejects PATCH must never trigger a DELETE fallback. */
    fun setDisconnected(library: ExternalLibrary, disconnected: Boolean): ExternalLibrary {
        require(uuidV4.matches(library.id) && library.revision > 0 && library.disconnected != disconnected)
        val payload = JSONObject().put("expected_revision", library.revision).put("disconnected", disconnected)
        val response = client.json("PATCH", "$collection/${library.id}", payload)
        val revision = response.revision()
        if (revision != library.revision + 1 || response.opt("disconnected") != disconnected) {
            throw IOException("外部库状态已变化，请刷新后重试")
        }
        return library.copy(revision = revision, disconnected = disconnected)
    }

    /** Permanently retire only the account's catalog. Never contact the storage provider. */
    fun remove(library: ExternalLibrary) {
        require(uuidV4.matches(library.id) && library.revision > 0)
        client.request("DELETE", "$collection/${library.id}?revision=${library.revision}", expectedStatus = 204, expectedBytes = 0)
    }

    fun createFolder(library: ExternalLibrary, name: String, parentId: String? = null): String {
        val current = catalog(library.id)
        requireRevision(library, current.library)
        val folders = current.library.folders
        val clean = name.trim()
        require(validExternalFolderName(clean)) { "无效的文件夹名称" }
        require(parentId == null || folders.any { it.id == parentId }) { "上级文件夹不存在" }
        require(folders.none { it.parentId == parentId && it.name == clean }) { "已存在同名文件夹" }
        val folder = ExternalFolder(WireCrypto.hex(WireCrypto.random(16)), clean, parentId)
        commit(current.library.copy(folders = folders + folder), current.files)
        return folder.id
    }

    fun deleteFolder(library: ExternalLibrary, id: String) {
        val current = catalog(library.id)
        requireRevision(library, current.library)
        val folders = current.library.folders
        require(folders.any { it.id == id }) { "文件夹不存在" }
        require(folders.none { it.parentId == id } && current.files.none { it.externalParent() == id }) {
            "请先清空文件夹"
        }
        commit(current.library.copy(folders = folders.filterNot { it.id == id }), current.files)
    }

    // Changes within a mount affect only the encrypted catalog. In particular,
    // moving a folder leaves all object URLs and file keys untouched.
    fun setFolderType(library: ExternalLibrary, id: String?, type: FolderType) {
        val current = catalog(library.id)
        requireRevision(library, current.library)
        val updated = if (id == null) current.library.copy(viewMode = type) else {
            require(current.library.folders.any { it.id == id }) { "文件夹不存在" }
            current.library.copy(folders = current.library.folders.map { if (it.id == id) it.copy(viewMode = type) else it })
        }
        commit(updated, current.files)
    }

    fun rename(library: ExternalLibrary, id: String, name: String) {
        val clean = name.trim()
        require(validExternalFolderName(clean)) { "无效的名称" }
        val current = catalog(library.id)
        requireRevision(library, current.library)
        val folders = current.library.folders
        if (folders.any { it.id == id }) {
            val renamed = folders.map { if (it.id == id) it.copy(name = clean) else it }
            validateExternalFolders(renamed)
            commit(current.library.copy(folders = renamed), current.files)
        } else {
            val row = current.file(id)
            require(!row.fileInfo().deleting) { "文件正在删除" }
            row.put("name", clean)
            commit(current.library, current.files)
        }
    }

    fun move(library: ExternalLibrary, ids: Collection<String>, parentId: String?) {
        if (ids.isEmpty()) return
        val current = catalog(library.id)
        requireRevision(library, current.library)
        val folders = current.library.folders
        require(parentId == null || folders.any { it.id == parentId }) { "目标文件夹不存在" }
        val pending = ids.toMutableSet()
        val moved = folders.map { if (pending.remove(it.id)) it.copy(parentId = parentId) else it }
        validateExternalFolders(moved)
        for (row in current.files) {
            if (!pending.remove(row.getString("id"))) continue
            require(!row.fileInfo().deleting) { "文件正在删除" }
            row.put("parentId", parentId)
        }
        require(pending.isEmpty()) { "文件或文件夹不存在" }
        commit(current.library.copy(folders = moved), current.files)
    }

    fun upload(library: ExternalLibrary, name: String, mime: String, input: InputStream,
        parentId: String? = null, createdAt: Instant? = null, checkActive: () -> Unit = {}): ExternalFile {
        require(name.isNotBlank()) { "缺少文件名" }
        val current = catalog(library.id)
        library.requireSameStorage(current.library)
        require(parentId == null || current.library.folders.any { it.id == parentId }) { "上级文件夹不存在" }
        return publish(current, name, mime, input, parentId, (createdAt ?: Instant.now()).toString(), checkActive)
    }

    fun replaceText(library: ExternalLibrary, file: ExternalFile, text: String): ExternalFile {
        val bytes = text.toByteArray(Charsets.UTF_8)
        require(bytes.size <= HOME_TEXT_LIMIT) { "文本文件过大" }
        val current = catalog(library.id)
        requireRevision(library, current.library)
        val row = current.file(file.id)
        val old = row.fileInfo()
        require(!old.deleting && old.size <= HOME_TEXT_LIMIT) { "文件已变更，请刷新" }
        // Publish the replacement and mark the old generation for deletion
        // in one revision. Neither operation is visible if the CAS fails.
        row.put("deleting", true)
        return publish(current, old.name, old.mime, bytes.inputStream(), old.parentId, old.createdAt, {}, retired = row)
    }

    private fun stage(library: ExternalLibrary, name: String, mime: String, input: InputStream, parentId: String?,
        createdAt: String, checkActive: () -> Unit, capturedAt: String? = null): JSONObject {
        val bucketed = library.decoration?.flat != true
        val policy = library.decoration?.takeIf { it.decoratesBytes }
        val carrier = policy?.carrier ?: "raw"
        val targets = JSONArray()
        var attempted = 0
        val id = WireCrypto.hex(WireCrypto.random(16))
        val key = WireCrypto.random(32)
        val iv = WireCrypto.random(12)
        val buffer = ByteArray(externalChunkSize)
        var count = 0
        var size = 0L
        var capturedTime = capturedAt
        try {
            while (true) {
                checkActive()
                val length = nextChunk(input, buffer)
                if (length == 0 && count > 0) break
                require(count < Int.MAX_VALUE) { "文件过大" }
                val i = count++
                val plain = if (length == buffer.size) buffer else buffer.copyOf(length)
                if (i == 0 && capturedTime == null && isImageFile(name, mime)) capturedTime = photoCaptureTime(plain)
                val cipher = WireCrypto.chunk(key, iv, i, id, plain)
                if (bucketed && i == 0) {
                    transport.ensureBucket(library, id)
                    checkActive()
                }
                if (policy == null) {
                    transport.transfer(library, "PUT", id, attempted++, cipher, bucketed = bucketed)
                } else {
                    var offset = 0
                    while (offset < cipher.size) {
                        checkActive()
                        val target = policy.sampleTarget(cipher.size - offset)
                        val end = minOf(cipher.size, offset + Decoration.geometry(carrier, target, policy.dense).capacity)
                        val part = Decoration.encodePart(carrier, target, cipher.copyOfRange(offset, end), policy.dense)
                        checkActive()
                        require(attempted < Int.MAX_VALUE) { "文件过大" }
                        transport.transfer(library, "PUT", id, attempted++, part, carrier = carrier, bucketed = bucketed)
                        targets.put(target)
                        offset = end
                    }
                }
                size += length
                if (length < buffer.size) break
            }
            checkActive()
            val entry = JSONObject().put("id", id).put("name", name).put("mime", mime)
                // Reserve the field so marking deletion also fits in a full catalog.
                .put("size", size).put("createdAt", createdAt).put("deleting", false)
                .put("key", WireCrypto.b64(key)).put("iv", WireCrypto.b64(iv))
                .put("parentId", parentId)
            if (capturedTime != null) entry.put("capturedAt", capturedTime)
            if (bucketed) entry.put("bucketed", true)
            if (policy != null) entry.put("layout", JSONObject().put("carrier", carrier).put("targets", targets).apply {
                if (policy.dense) put("dense", true)
            })
            return entry
        } catch (e: Exception) {
            for (i in 0 until attempted) {
                try { transport.transfer(library, "DELETE", id, i, carrier = carrier, bucketed = bucketed) }
                catch (cleanup: Exception) { e.addSuppressed(cleanup); break }
            }
            throw e
        }
    }

    // Never delete objects after an ambiguous catalog acknowledgement.
    private fun publishBatch(current: Catalog, stageFiles: (MutableList<JSONObject>) -> Unit): Long {
        val staged = mutableListOf<JSONObject>()
        var writingCatalog = false
        try {
            stageFiles(staged)
            writingCatalog = true
            return commit(current.library, current.files + staged)
        } catch (e: Exception) {
            if (!writingCatalog || (e is StatusException && e.status in 400..499)) {
                for (row in staged) {
                    try { deleteObjects(current.library, row.put("deleting", true)) }
                    catch (cleanup: Exception) { e.addSuppressed(cleanup) }
                }
            }
            throw e
        }
    }

    private fun publish(current: Catalog, name: String, mime: String, input: InputStream, parentId: String?,
        createdAt: String, checkActive: () -> Unit, retired: JSONObject? = null): ExternalFile {
        val entry = stage(current.library, name, mime, input, parentId, createdAt, checkActive)
        val revision = publishBatch(current) { it.add(entry) }
        if (retired != null) {
            // The new file is already durable. A failed cleanup leaves a
            // retryable tombstone and must never trigger upload rollback.
            try {
                removeMarked(current.library.copy(revision = revision), current.files + entry, retired)
            } catch (_: IOException) {
                // The next refresh exposes the pending deletion for retry.
            }
        }
        return entry.fileInfo()
    }

    /** Publish a move into an external destination only after every new object
     * passes an authenticated read-back. The one CAS also covers empty folders. */
    internal fun receiveMove(
        library: ExternalLibrary, parentId: String?, sourceParent: String?, folders: Collection<CloudFolder>,
        files: Collection<CloudFile>, checkActive: () -> Unit, open: (CloudFile) -> InputStream,
    ): ExternalLibrary {
        val current = catalog(library.id)
        requireRevision(library, current.library)
        val parents = mutableMapOf(sourceParent to parentId)
        val newFolders = folders.map { folder ->
            val id = WireCrypto.hex(WireCrypto.random(16))
            parents[folder.id] = id
            ExternalFolder(id, folder.name, parents.getValue(folder.parentId), folder.type)
        }
        val draft = library.copy(folders = library.folders + newFolders)
        validateExternalFolders(draft.folders)
        val revision = publishBatch(Catalog(draft, current.files)) { staged ->
            for (file in files) {
                checkActive()
                val source = MessageDigest.getInstance("SHA-256")
                val row = DigestInputStream(open(file), source).use { input ->
                    stage(draft, file.name, file.mime, input, parents.getValue(file.parentId),
                        file.createdAt ?: Instant.now().toString(), checkActive, file.capturedAt)
                }
                staged.add(row)
                val hash = source.digest()
                val copy = MessageDigest.getInstance("SHA-256")
                for (chunk in readChunks(draft, row, checkActive)) copy.update(chunk)
                if (row.getLong("size") != file.size || !hash.contentEquals(copy.digest()) ||
                    file.sha256 != null && !file.sha256.equals(WireCrypto.hex(hash), ignoreCase = true)) {
                    throw IOException("目标文件校验失败")
                }
            }
            checkActive()
        }
        return draft.copy(revision = revision, fileCount = current.files.size + files.size)
    }

    fun download(library: ExternalLibrary, file: ExternalFile, output: OutputStream, checkActive: () -> Unit = {}) {
        readFile(library, file, checkActive) { bytes -> output.write(bytes); true }
    }

    /** Deliver a complete authenticated chunk at a time. Thumbnails can stop after the first chunk. */
    fun readFile(library: ExternalLibrary, file: ExternalFile, checkActive: () -> Unit, consume: (ByteArray) -> Boolean) {
        for (chunk in readChunks(library, file, checkActive)) if (!consume(chunk)) return
    }

    internal fun readChunks(library: ExternalLibrary, file: ExternalFile, checkActive: () -> Unit): Sequence<ByteArray> = sequence {
        checkActive()
        val current = catalog(library.id)
        val row = current.file(file.id)
        require(row.getLong("size") == file.size) { "文件已变更，请刷新" }
        yieldAll(readChunks(current.library, row, checkActive))
    }

    private fun readChunks(library: ExternalLibrary, row: JSONObject, checkActive: () -> Unit): Sequence<ByteArray> = sequence {
        val entry = row.fileInfo()
        require(!entry.deleting) { "文件正在删除" }
        val key = WireCrypto.unb64(row.getString("key"))
        val iv = WireCrypto.unb64(row.getString("iv"))
        val layout = ExternalLayout.read(row, entry.size)
        var part = 0
        for (i in 0 until chunks(entry.size)) {
            checkActive()
            val length = minOf(externalChunkSize.toLong(), entry.size - i.toLong() * externalChunkSize).toInt()
            val cipher = if (layout == null) {
                transport.transfer(library, "GET", entry.id, i, expectedBytes = length + 16, bucketed = entry.bucketed)
            } else {
                val buffer = ByteArray(length + 16)
                var offset = 0
                while (offset < buffer.size) {
                    checkActive()
                    val target = layout.targets[part]
                    val geo = Decoration.geometry(layout.carrier, target, layout.dense)
                    val n = minOf(buffer.size - offset, geo.capacity)
                    val bytes = transport.transfer(library, "GET", entry.id, part++,
                        expectedBytes = geo.size, carrier = layout.carrier, bucketed = entry.bucketed)
                    Decoration.decodePart(layout.carrier, target, bytes, n, layout.dense).copyInto(buffer, offset)
                    offset += n
                }
                buffer
            }
            val plain = WireCrypto.openChunk(key, iv, i, entry.id, cipher)
            checkActive()
            yield(plain)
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
        removeMarked(marked, current.files, row)
    }

    /** Check the exact selection revision before expanding folders. Keep the
     * tree and all deletion markers on partial failure so retries are safe. */
    fun deleteSelected(library: ExternalLibrary, ids: Collection<String>) = deleteSelected(library, ids, null) {}

    internal fun deleteSelected(
        library: ExternalLibrary, ids: Collection<String>, destination: JSONObject?, checkActive: () -> Unit,
    ) {
        if (ids.isEmpty()) return
        val current = catalog(library.id)
        requireRevision(library, current.library)
        val folders = current.library.folders
        val selected = ids.toSet()
        val folderIds = folders.mapTo(mutableSetOf()) { it.id }
        val filesById = current.files.associateBy { it.getString("id") }
        require(selected.all { it in folderIds || it in filesById }) { "文件或文件夹不存在" }

        val children = folders.groupBy { it.parentId }
        val removing = mutableSetOf<String>()
        val pending = ArrayDeque(selected.filter { it in folderIds })
        while (pending.isNotEmpty()) {
            val parent = pending.removeFirst()
            if (removing.add(parent)) children[parent]?.forEach { pending.addLast(it.id) }
        }
        val victims = filesById.filter { (id, row) -> id in selected || row.externalParent() in removing }
        checkActive()
        var marked = current.library
        if (victims.isNotEmpty()) {
            victims.values.forEach { it.put("deleting", true) }
            marked = marked.copy(revision = commit(marked, current.files, destination))
            victims.values.forEach { deleteObjects(marked, it) }
        }
        val kept = current.files.filterNot { it.getString("id") in victims }
        // For empty trees the final update is also the first destructive write.
        commit(marked.copy(folders = folders.filterNot { it.id in removing }), kept, destination.takeIf { victims.isEmpty() })
    }

    private fun removeMarked(marked: ExternalLibrary, files: List<JSONObject>, row: JSONObject) {
        deleteObjects(marked, row)
        commit(marked, files.filterNot { it.getString("id") == row.getString("id") })
    }

    private fun deleteObjects(marked: ExternalLibrary, row: JSONObject) {
        val entry = row.fileInfo()
        require(entry.deleting)
        val layout = ExternalLayout.read(row, entry.size)
        val count = layout?.targets?.size ?: chunks(entry.size)
        for (i in 0 until count) transport.transfer(marked, "DELETE", entry.id, i,
            carrier = layout?.carrier ?: "raw", bucketed = entry.bucketed)
    }
}
