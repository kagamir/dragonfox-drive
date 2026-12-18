package dev.dragonfox.drive.transfer

import dev.dragonfox.drive.mounts.MountedLibrary
import dev.dragonfox.drive.mounts.inFolders
import dev.dragonfox.drive.mounts.mountPath
import dev.dragonfox.drive.mounts.mounts
import dev.dragonfox.drive.mounts.resolve
import dev.dragonfox.drive.protocol.CloudFile
import dev.dragonfox.drive.protocol.CloudFolder
import dev.dragonfox.drive.protocol.DriveClient
import dev.dragonfox.drive.protocol.ExternalLibraries
import dev.dragonfox.drive.protocol.StatusException
import dev.dragonfox.drive.protocol.cloudTimestamp
import dev.dragonfox.drive.protocol.moveGuard
import dev.dragonfox.drive.protocol.validExternalFolderName
import org.json.JSONObject
import java.io.IOException
import java.io.InputStream
import java.security.MessageDigest
import java.time.Instant

internal class MoveConflict(val containsMount: Boolean) : IOException()

private fun unchanged(condition: Boolean) {
    if (!condition) throw StatusException(409, "文件或目录已变更，请刷新后重试")
}

/** Home selects siblings. Preserve parent-first order even for very deep trees. */
private data class Selection(
    val parent: String?, val folders: Map<String, CloudFolder>, val files: Map<String, CloudFile>,
)

private fun select(ids: Set<String>, folders: List<CloudFolder>, files: List<CloudFile>): Selection {
    val roots = folders.filter { it.id in ids }
    val leaves = files.filter { it.id in ids }
    val parents = (roots.map { it.parentId } + leaves.map { it.parentId }).toSet()
    unchanged(roots.size + leaves.size == ids.size && parents.size == 1)
    val children = folders.groupBy { it.parentId }
    val tree = linkedMapOf<String, CloudFolder>()
    val queue = ArrayDeque(roots)
    while (queue.isNotEmpty()) {
        val folder = queue.removeFirst()
        unchanged(tree.put(folder.id, folder) == null)
        for (child in children[folder.id].orEmpty()) queue.add(child)
    }
    return Selection(parents.single(), tree, files.filter { it.id in ids || it.parentId in tree }.associateBy { it.id })
}

private fun Selection.preflight(target: TransferLocation, parentId: String?, mounts: List<MountedLibrary>) {
    unchanged(target.hasFolder(parentId))
    if (mounts.any { it.config.mountParentId in folders }) throw MoveConflict(true)
    val names = mutableSetOf<Pair<String?, String>>()
    fun reserve(parent: String?, name: String) {
        if (!names.add(parent to name)) throw MoveConflict(false)
    }
    val destinations = if (target.mount == null) mounts.inFolders(target.folders) else target.folders
    for (item in destinations) if (item.parentId == parentId) names.add(parent to item.name)
    for (item in target.files) if (item.parentId == parentId) names.add(parent to item.name)
    for (folder in folders.values) {
        if (target.mount != null) require(validExternalFolderName(folder.name)) { "无效的文件夹名称" }
        reserve(folder.parentId, folder.name)
    }
    for (file in files.values) reserve(file.parentId, file.name)
}

// Pull one authenticated chunk at a time. Never spool plaintext to disk or
// queue a whole file, and propagate provider errors directly to upload cleanup.
private class ChunkInputStream(private val chunks: Iterator<ByteArray>) : InputStream() {
    private var bytes = ByteArray(0)
    private var offset = 0

    override fun read(): Int = if (availableChunk()) bytes[offset++].toInt() and 255 else -1

    override fun read(buffer: ByteArray, off: Int, len: Int): Int {
        if (len == 0) return 0
        if (!availableChunk()) return -1
        val n = minOf(len, bytes.size - offset)
        bytes.copyInto(buffer, off, offset, offset + n)
        offset += n
        return n
    }

    private fun availableChunk(): Boolean {
        while (offset == bytes.size) {
            if (!chunks.hasNext()) return false
            bytes = chunks.next()
            offset = 0
        }
        return true
    }
}

private fun Selection.copyIntoLocal(
    client: DriveClient, parentId: String?, source: TransferLocation, checkActive: () -> Unit,
): JSONObject {
    val mapped = mutableMapOf<String, CloudFolder>()
    fun parent(id: String?) = if (id == this.parent) parentId else mapped.getValue(requireNotNull(id)).id
    for (folder in folders.values) {
        checkActive()
        mapped[folder.id] = client.createFolder(parent(folder.parentId), folder.name, folder.type)
    }
    val copies = files.values.map { file ->
        checkActive()
        val created = file.createdAt?.let(::cloudTimestamp)?.let(Instant::parse)
        client.uploadStream(parent(file.parentId), file.name, file.size, file.mime, created, {
            ChunkInputStream(source.readChunks(file, checkActive).iterator())
        }, { checkActive() }, file.capturedAt)
    }
    checkActive()
    val mounts = ExternalLibraries(client).mounts()
    val verified = TransferLocation.forMove(client, parentId, mounts)
    unchanged(verified.hasFolder(parentId))
    verified.verify(mapped.values, copies, mounts, checkActive)
    val local = requireNotNull(verified.local)
    return JSONObject().put("folder_snapshot", local.folderSnapshot).put("file_snapshot", local.fileSnapshot)
}

private fun TransferLocation.verify(
    folders: Collection<CloudFolder>, files: List<CloudFile>, mounts: List<MountedLibrary>, checkActive: () -> Unit,
) {
    val allFolders = mounts.inFolders(this.folders)
    val byFolder = allFolders.associateBy { it.id }
    val byFile = this.files.associateBy { it.id }
    val names = mutableSetOf<Pair<String?, String>>()
    val duplicates = mutableSetOf<Pair<String?, String>>()
    for (item in allFolders) if (!names.add(item.parentId to item.name)) duplicates.add(item.parentId to item.name)
    for (item in this.files) if (!names.add(item.parentId to item.name)) duplicates.add(item.parentId to item.name)
    for (folder in folders) {
        val actual = byFolder[folder.id]
        unchanged(actual?.copy(createdAt = null) == folder && (folder.parentId to folder.name) !in duplicates)
    }
    for (expected in files) {
        checkActive()
        val actual = byFile[expected.id]
        unchanged(actual == expected && (expected.parentId to expected.name) !in duplicates)
        // Always authenticate the bytes from storage, even when a local
        // manifest already contains the original upload digest.
        val digest = MessageDigest.getInstance("SHA-256")
        read(expected, checkActive) { digest.update(it); true }
        if (digest.hexDigest() != expected.sha256) throw IOException("目标文件校验失败")
    }
}

/** Copy and verify the entire selection before the first destructive write.
 * Both inventories are guarded in the server transaction. An interrupted
 * transfer can leave a copy but never removes unverified source items. */
internal fun moveAcrossLibraries(
    client: DriveClient, ids: Collection<String>, parentId: String?, localFolders: List<CloudFolder>,
    localFiles: List<CloudFile>, mounts: List<MountedLibrary>, checkActive: () -> Unit,
) {
    if (ids.isEmpty()) return
    val selected = ids.toSet()
    val from = selected.first().mountPath()
    val to = parentId.mountPath()
    require(from?.libraryId != to?.libraryId)
    require(selected.all { id ->
        val path = id.mountPath()
        if (from == null) path == null else path?.libraryId == from.libraryId && path.itemId != null
    })

    checkActive()
    val provider = ExternalLibraries(client)
    val before = provider.mounts()
    val source = TransferLocation.forMove(client, selected.first(), before)
    val target = TransferLocation.forMove(client, parentId, before)
    val selection = select(selected, source.folders, source.files)
    if (source.mount == null) {
        unchanged(selection == select(selected, localFolders, localFiles))
        unchanged(source.local!!.pendingParents.none { it in selection.folders })
    } else {
        unchanged(mounts.resolve(source.mount.path).config.revision == source.mount.config.revision)
        unchanged(selection.files.keys.none { it in source.pending })
    }
    if (to != null) unchanged(mounts.resolve(to).config.revision == before.resolve(to).config.revision)
    selection.preflight(target, parentId, before)

    val published = if (to == null) null else provider.receiveMove(
        before.resolve(to).config, to.itemId, selection.parent, selection.folders.values, selection.files.values,
        checkActive,
    ) { file -> ChunkInputStream(source.readChunks(file, checkActive).iterator()) }
    val guard = published?.moveGuard() ?: selection.copyIntoLocal(client, parentId, source, checkActive)
    checkActive()
    if (from == null) {
        val after = provider.mounts()
        unchanged(after.none { it.config.mountParentId in selection.folders })
        checkActive()
        client.deleteMoved(source.local!!, selection.folders.keys, selection.files.keys, requireNotNull(published))
    } else {
        provider.deleteSelected(source.mount!!.config, selected.map { requireNotNull(from.destination(it)) }, guard, checkActive)
    }
}
