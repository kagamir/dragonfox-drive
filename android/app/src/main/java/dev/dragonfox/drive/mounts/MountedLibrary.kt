package dev.dragonfox.drive.mounts

import dev.dragonfox.drive.protocol.CloudFile
import dev.dragonfox.drive.protocol.CloudFolder
import dev.dragonfox.drive.protocol.ExternalFile
import dev.dragonfox.drive.protocol.ExternalLibraries
import dev.dragonfox.drive.protocol.ExternalLibrary
import dev.dragonfox.drive.protocol.ExternalStorageException
import java.io.IOException

/**
 * Home, transfers and persisted sync destinations share these IDs. A local UUID and two
 * catalogs with the same internal file ID must never address the same object.
 */
internal data class MountPath(val libraryId: String, val itemId: String? = null) {
    val root get() = "mount:$libraryId"
    val id get() = if (itemId == null) root else "$root:$itemId"

    fun child(item: String?) = copy(itemId = item).id

    fun destination(target: String?): String? {
        val dest = requireNotNull(target.mountPath())
        require(dest.libraryId == libraryId)
        return dest.itemId
    }
}

internal fun String?.mountPath(): MountPath? {
    if (this == null || !startsWith("mount:")) return null
    val parts = split(':')
    require(parts.size in 2..3 && parts.drop(1).all { it.isNotEmpty() })
    return MountPath(parts[1], parts.getOrNull(2))
}

internal fun ExternalFile.asCloudFile(path: MountPath): CloudFile =
    CloudFile(path.child(id), path.child(parentId), name, size, revision = id, mime = mime, createdAt = createdAt,
        capturedAt = capturedAt)

internal class MountedLibrary(val config: ExternalLibrary, records: List<ExternalFile>) {
    val path = MountPath(config.id)
    private val byId = records.associateBy { it.id }
    val folders = config.folders.map { CloudFolder(path.child(it.id), path.child(it.parentId), it.name, it.viewMode) }
    val files = records.map { it.asCloudFile(path) }
    val pending = records.filter { it.deleting }.mapTo(mutableSetOf()) { path.child(it.id) }

    fun root(localIds: Set<String>) = CloudFolder(path.id, config.mountParentId?.takeIf { it in localIds },
        config.name, config.viewMode)

    fun file(id: String): ExternalFile = byId[path.destination(id)] ?: throw IOException("File unavailable")
}

internal fun ExternalLibraries.mounts(skipUnreadable: () -> Unit = {}) =
    snapshot(skipUnreadable = skipUnreadable).map { (library, files) -> MountedLibrary(library, files) }

internal fun List<MountedLibrary>.resolve(path: MountPath): MountedLibrary =
    find { it.config.id == path.libraryId } ?: throw ExternalStorageException("GET", "library_missing")

internal fun List<MountedLibrary>.inFolders(local: List<CloudFolder>): List<CloudFolder> {
    if (isEmpty()) return local
    val localIds = local.mapTo(mutableSetOf()) { it.id }
    return buildList {
        addAll(local)
        for (mount in this@inFolders) {
            add(mount.root(localIds))
            addAll(mount.folders)
        }
    }
}
