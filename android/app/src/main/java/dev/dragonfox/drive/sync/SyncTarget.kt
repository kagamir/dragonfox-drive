package dev.dragonfox.drive.sync

import dev.dragonfox.drive.protocol.DriveClient
import dev.dragonfox.drive.protocol.filesystemCreatedAt
import dev.dragonfox.drive.protocol.validExternalFolderName
import dev.dragonfox.drive.transfer.TransferLocation
import dev.dragonfox.drive.transfer.UploadSource
import java.io.File
import java.security.DigestInputStream
import java.security.MessageDigest
import java.time.Instant

/** One fresh account-scoped view per scan. A vanished mount or folder must never redirect a backup. */
internal class SyncTarget(
    private val client: DriveClient,
    private val destination: String?,
    private val cachedDigest: (String, String, () -> String) -> String,
) {
    private val location = TransferLocation(client, destination)

    init {
        check(location.hasFolder(destination)) { "云端目标目录已被移除，请重新选择" }
    }

    private val index = CloudIndex(location.folders, location.files.filterNot { it.id in location.pending })

    fun matches(file: File, path: List<String>, checkActive: () -> Unit, localDigest: () -> String): Boolean {
        val matches = index.candidates(destination, path, file.name, file.length())
        if (matches.isEmpty()) return false
        val local = localDigest()
        return matches.any { remote ->
            val hash = remote.sha256 ?: cachedDigest("remote:${remote.id}", remote.revision) {
                checkNotNull(location.contentSha256(remote, checkActive)) { "文件正在删除，请重新扫描" }
            }
            local.equals(hash, ignoreCase = true)
        }
    }

    fun upload(file: File, path: List<String>, mime: String, checkActive: () -> Unit, progress: (Long) -> Unit) {
        checkActive()
        if (location.mount != null) require(path.all(::validExternalFolderName)) { "无效的外部库文件夹名称" }
        val parent = index.ensureFolder(destination, path) { id, name ->
            checkActive()
            location.createFolder(id, name)
        }
        checkActive()
        if (location.mount == null) {
            client.upload(parent, file, mime, progress)
            return
        }

        require(file.isFile) { "找不到本地文件" }
        val size = file.length()
        val modified = file.lastModified()
        val createdAt = filesystemCreatedAt(file.toPath()) ?: modified.takeIf { it > 0 }?.let(Instant::ofEpochMilli)
        val hash = MessageDigest.getInstance("SHA-256")
        val source = UploadSource(size) { DigestInputStream(file.inputStream(), hash) }
        val saved = location.upload(parent, file.name, mime, createdAt, source, {
            checkActive()
            check(file.length() == size && file.lastModified() == modified) { "本地文件在上传期间发生变化，将在下一次同步重试" }
        }, progress)
        // A published external file has an immutable ID. Seed the same cache used for
        // authenticated reads so the next scan does not download a newly backed-up video.
        cachedDigest("remote:${saved.id}", saved.revision) { hash.digest().hex() }
    }
}
