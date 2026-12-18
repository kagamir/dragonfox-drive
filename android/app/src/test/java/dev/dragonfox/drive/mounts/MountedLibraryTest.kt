package dev.dragonfox.drive.mounts

import dev.dragonfox.drive.protocol.CloudFolder
import dev.dragonfox.drive.protocol.ExternalFile
import dev.dragonfox.drive.protocol.ExternalFolder
import dev.dragonfox.drive.protocol.ExternalLibrary
import dev.dragonfox.drive.protocol.FolderType
import java.io.IOException
import org.junit.Assert.*
import org.junit.Test

class MountedLibraryTest {
    private val local = CloudFolder("parent", null, "Local")
    private val folder = ExternalFolder("sub", "Photos", viewMode = FolderType.PHOTOS)
    private val library = ExternalLibrary("Archive", "https://example.invalid", mountParentId = local.id,
        folders = listOf(folder), viewMode = FolderType.NORMAL)
    private val file = ExternalFile("file", "a.png", "image/png", 120, "2026-01-01T00:00:00Z", false, folder.id)

    @Test fun projectedIdsKeepIdenticalCatalogEntriesInDifferentLibrariesSeparate() {
        val first = MountedLibrary(library, listOf(file))
        val second = MountedLibrary(library.copy(id = "other"), listOf(file.copy(deleting = true)))
        val mounts = listOf(first, second)
        val folders = mounts.inFolders(listOf(local))
        assertEquals(5, folders.map { it.id }.toSet().size)
        assertEquals(local.id, folders.single { it.id == first.path.id }.parentId)
        assertEquals(FolderType.NORMAL, folders.single { it.id == first.path.id }.type)
        val sub = first.folders.single()
        assertEquals(FolderType.PHOTOS, sub.type)
        assertEquals(first.path.id, sub.parentId)
        val projected = first.files.single()
        assertEquals(sub.id, projected.parentId)
        assertTrue(projected.isImage)
        assertEquals(file, first.file(projected.id))
        assertEquals(first, mounts.resolve(projected.id.mountPath()!!))
        assertFalse(projected.id in second.pending)
        assertEquals(setOf(second.files.single().id), second.pending)
        assertThrows(IllegalArgumentException::class.java) { second.file(projected.id) }
        assertThrows(IllegalArgumentException::class.java) { first.path.destination(null) }
        assertThrows(IllegalArgumentException::class.java) { first.path.destination(local.id) }
        assertNull(first.path.destination(first.path.id))
        assertEquals(folder.id, first.path.destination(sub.id))
        assertThrows(IOException::class.java) { listOf(second).resolve(first.path) }
    }

    @Test fun missingOrDeletedLocalParentReturnsMountToRootWithoutChangingContents() {
        val mount = MountedLibrary(library, listOf(file))
        assertNull(mount.root(emptySet()).parentId)
        assertNull(local.id.mountPath())
        assertNull(MountedLibrary(library.copy(mountParentId = null), emptyList()).root(setOf(local.id)).parentId)
        assertEquals(mount.path.id, mount.folders.single().parentId)
        assertEquals(local.id, mount.root(setOf(local.id)).parentId)
        assertEquals(file, mount.file(mount.files.single().id))
    }
}
