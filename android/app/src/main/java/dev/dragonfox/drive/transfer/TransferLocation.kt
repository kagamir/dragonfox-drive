package dev.dragonfox.drive.transfer

import dev.dragonfox.drive.mounts.asCloudFile
import dev.dragonfox.drive.mounts.MountedLibrary
import dev.dragonfox.drive.mounts.mountPath
import dev.dragonfox.drive.mounts.mounts
import dev.dragonfox.drive.mounts.resolve
import dev.dragonfox.drive.protocol.CloudFile
import dev.dragonfox.drive.protocol.CloudFolder
import dev.dragonfox.drive.protocol.DriveClient
import dev.dragonfox.drive.protocol.ExternalFile
import dev.dragonfox.drive.protocol.ExternalLibraries
import dev.dragonfox.drive.protocol.LocalMoveInventory
import dev.dragonfox.drive.protocol.requireSameStorage
import java.io.FilterInputStream
import java.io.IOException
import java.security.MessageDigest
import java.time.Instant

/** Resolve the selected tree again after the document picker returns, including on retry.
 * A missing destination must fail before any bytes are written to another library or to Home. */
internal class TransferLocation private constructor(
    private val client: DriveClient, val mount: MountedLibrary?, val local: LocalMoveInventory?,
) {
    constructor(client: DriveClient, id: String?) : this(
        client, id.mountPath()?.let { ExternalLibraries(client).mounts().resolve(it) }, null,
    )

    companion object {
        fun forMove(client: DriveClient, id: String?, mounts: List<MountedLibrary>): TransferLocation {
            val mount = id.mountPath()?.let { mounts.resolve(it) }
            return TransferLocation(client, mount, if (mount == null) client.moveInventory() else null)
        }
    }

    private val provider = ExternalLibraries(client)
    private val uploaded = mutableMapOf<String, ExternalFile>()
    val folders = mount?.folders ?: local?.folders ?: client.listFolders()
    val files = mount?.files ?: local?.files ?: client.listFiles()
    val pending = mount?.pending.orEmpty()

    fun hasFolder(id: String?): Boolean = id == mount?.path?.id || folders.any { it.id == id }

    fun createFolder(parent: String?, name: String): CloudFolder {
        val library = mount ?: return client.createFolder(parent, name)
        val path = library.path
        val parentId = path.destination(parent)
        // Earlier entries in this import may already have advanced the catalog revision.
        val latest = provider.mounts().resolve(path)
        library.config.requireSameStorage(latest.config)
        val id = provider.createFolder(latest.config, name, parentId)
        return CloudFolder(path.child(id), parent, name)
    }

    fun read(file: CloudFile, checkActive: () -> Unit, consume: (ByteArray) -> Boolean) {
        for (chunk in readChunks(file, checkActive)) if (!consume(chunk)) return
    }

    fun readChunks(file: CloudFile, checkActive: () -> Unit): Sequence<ByteArray> {
        val library = mount ?: return client.readChunks(file, checkActive)
        return provider.readChunks(library.config, uploaded[file.id] ?: library.file(file.id), checkActive)
    }

    fun contentSha256(file: CloudFile, checkActive: () -> Unit): String? {
        if (mount == null) return client.contentSha256(file, checkActive)
        if (file.id in mount.pending) return null
        val digest = MessageDigest.getInstance("SHA-256")
        read(file, checkActive) { digest.update(it); true }
        return digest.hexDigest()
    }

    fun upload(parent: String?, name: String, mime: String, createdAt: Instant?, source: UploadSource,
        checkActive: () -> Unit, progress: (Long) -> Unit): CloudFile {
        val library = mount ?: return client.uploadStream(parent, name, source.size, mime, createdAt, source.open, progress)
        val parentId = library.path.destination(parent)
        val result = source.open().use { stream ->
            val input = object : FilterInputStream(stream) {
                var read = 0L
                override fun read(buffer: ByteArray, offset: Int, length: Int): Int {
                    checkActive()
                    val n = super.read(buffer, offset, length)
                    if (n > 0) read += n
                    if (read > source.size || n < 0 && read != source.size) throw IOException("File size changed during upload")
                    progress(read)
                    return n
                }
            }
            provider.upload(library.config, name, mime, input, parentId, createdAt, checkActive)
        }
        return result.asCloudFile(library.path).also { uploaded[it.id] = result }
    }
}
