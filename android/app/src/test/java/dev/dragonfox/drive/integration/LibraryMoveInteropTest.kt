package dev.dragonfox.drive.integration

import dev.dragonfox.drive.mounts.MountPath
import dev.dragonfox.drive.mounts.mounts
import dev.dragonfox.drive.mounts.resolve
import dev.dragonfox.drive.protocol.DecorationPolicy
import dev.dragonfox.drive.protocol.DriveClient
import dev.dragonfox.drive.protocol.DriveHttp
import dev.dragonfox.drive.protocol.ExternalDecorationTest
import dev.dragonfox.drive.protocol.ExternalLibraries
import dev.dragonfox.drive.protocol.ExternalLibrary
import dev.dragonfox.drive.protocol.FolderType
import dev.dragonfox.drive.protocol.StatusException
import dev.dragonfox.drive.transfer.MoveConflict
import dev.dragonfox.drive.transfer.moveAcrossLibraries
import okhttp3.mockwebserver.Dispatcher
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.RecordedRequest
import okio.Buffer
import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.ByteArrayOutputStream
import java.time.Instant
import java.util.UUID
import javax.crypto.AEADBadTagException

/** Keep the actual Rust file/catalog endpoints and simulate only provider objects. */
class LibraryMoveInteropTest {
    @get:Rule val temp = TemporaryFolder()

    private class Storage(server: String) : Dispatcher() {
        val relay = ExternalDecorationTest.Relay()
        val api = DriveHttp(server)
        @Volatile var onVerify: (() -> Unit)? = null

        override fun dispatch(request: RecordedRequest): MockResponse {
            if (request.getHeader("X-DF-Target") != null) {
                if (request.method == "GET") onVerify?.invoke()
                return relay.dispatch(request)
            }
            val token = request.getHeader("Authorization")?.removePrefix("Bearer ")
            return try {
                val bytes = api.request(request.method!!, request.path!!, token,
                    request.body.readByteArray().takeIf { it.isNotEmpty() },
                    binary = request.getHeader("Content-Type") == "application/octet-stream")
                MockResponse().setBody(Buffer().write(bytes))
            } catch (e: StatusException) {
                MockResponse().setResponseCode(e.status)
            }
        }
    }

    private val dav = ExternalLibrary("DAV", "https://dav.example/", mode = "relay")
    private val s3 = ExternalLibrary("S3", "https://s3.example/", protocol = "s3", mode = "relay",
        bucket = "archive", accessKey = "key", secretKey = "secret",
        decoration = DecorationPolicy(carrier = "png", dense = true))
    private val first = MountPath(dav.id)
    private val second = MountPath(s3.id)

    private fun withStorage(test: (DriveClient, ExternalLibraries, Storage) -> Unit) {
        withTestServer(temp.newFolder()) { server ->
            MockWebServer().use { proxy ->
                val storage = Storage(server)
                proxy.dispatcher = storage
                val client = DriveClient.register(proxy.url("/").toString(), "library_move", UUID.randomUUID().toString()) {}
                val api = ExternalLibraries(client)
                api.save(dav)
                api.save(s3)
                test(client, api, storage)
            }
        }
    }

    private fun DriveClient.move(ids: List<String>, destination: String?, check: () -> Unit = {}) {
        moveAcrossLibraries(this, ids, destination, listFolders(), listFiles(), ExternalLibraries(this).mounts(), check)
    }

    @Test fun nestedSelectionMovesFromLocalThroughDavAndS3AndBack() = withStorage { client, api, storage ->
        val album = client.createFolder(null, "Photos", FolderType.PHOTOS)
        client.createFolder(album.id, "Empty")
        val top = client.createTextFile(null, "empty.txt")
        val bytes = ByteArray(4 * 1024 * 1024 + 17) { (it % 251).toByte() }
        val created = Instant.parse("2025-12-24T13:45:22Z")
        val captured = "2024-06-01T05:00:00Z"
        client.uploadStream(album.id, "a.jpg", bytes.size.toLong(), "image/jpeg",
            created, { bytes.inputStream() }, {}, captured)
        client.move(listOf(album.id, top.id), first.id)
        assertTrue(client.listFolders().isEmpty() && client.listFiles().isEmpty())
        val davTree = api.mounts().resolve(first)
        assertEquals(listOf("Photos", "Empty"), davTree.folders.map { it.name })
        assertEquals(3, storage.relay.objects.size)
        assertEquals(2L, davTree.config.revision) // one publication for the whole selection

        val folder = api.createFolder(api.mounts().resolve(second).config, "Archive")
        client.move(listOf(davTree.folders.first().id, davTree.files.first { it.size == 0L }.id), second.child(folder))
        val trees = api.mounts()
        assertTrue(trees.resolve(first).let { it.files.isEmpty() && it.folders.isEmpty() })
        assertTrue(storage.relay.objects.isNotEmpty() && storage.relay.objects.keys.all { it.endsWith(".png") })
        val s3Tree = trees.resolve(second)
        val selected = s3Tree.files.filter { it.parentId == second.child(folder) }.map { it.id } +
            s3Tree.folders.filter { it.parentId == second.child(folder) }.map { it.id }
        client.move(selected, null)
        assertTrue(storage.relay.objects.isEmpty())
        val folders = client.listFolders()
        val restored = folders.first { it.name == "Photos" }
        assertEquals(FolderType.PHOTOS, restored.type)
        assertEquals(restored.id, folders.single { it.name == "Empty" }.parentId)
        val files = client.listFiles()
        assertNull(files.single { it.name == "empty.txt" && it.size == 0L }.parentId)
        val image = files.single { it.name == "a.jpg" }
        assertEquals(restored.id, image.parentId)
        assertEquals("image/jpeg", image.mime)
        assertEquals(created.toString(), image.createdAt)
        assertEquals(captured, image.capturedAt)
        val result = ByteArrayOutputStream()
        client.readFile(image, {}) { result.write(it); true }
        assertArrayEquals(bytes, result.toByteArray())
    }

    @Test fun staleOrConflictingSelectionsDoNotCopyAnyBytes() = withStorage { client, api, storage ->
        val folder = client.createFolder(null, "A")
        val source = client.createTextFile(null, "note.txt", "original")
        api.createFolder(api.mounts().resolve(first).config, "note.txt")
        val conflict = assertThrows(MoveConflict::class.java) { client.move(listOf(folder.id, source.id), first.id) }
        assertFalse(conflict.containsMount)
        assertEquals(1, api.mounts().resolve(first).folders.size)
        api.save(api.mounts().resolve(second).config.copy(mountParentId = folder.id))
        assertTrue(assertThrows(MoveConflict::class.java) { client.move(listOf(folder.id), first.id) }.containsMount)

        val before = client.listFiles()
        client.renameFile(source.id, "renamed.txt")
        val failure = assertThrows(StatusException::class.java) {
            moveAcrossLibraries(client, listOf(source.id), first.id, client.listFolders(), before, api.mounts()) {}
        }
        assertEquals(409, failure.status)
        assertTrue(storage.relay.objects.isEmpty())
    }

    @Test fun failedReadBackAndInterruptedTransfersKeepAllSources() = withStorage { client, api, storage ->
        val ids = listOf("a", "b").map { client.createTextFile(null, it, it).id }
        assertThrows(java.util.concurrent.CancellationException::class.java) {
            client.move(ids, first.id) {
                if (storage.relay.objects.isNotEmpty()) throw java.util.concurrent.CancellationException()
            }
        }
        assertTrue(api.mounts().resolve(first).files.isEmpty())
        assertTrue(storage.relay.objects.isEmpty())
        storage.onVerify = { storage.relay.objects.values.forEach { it[0] = (it[0].toInt() xor 1).toByte() } }
        assertThrows(AEADBadTagException::class.java) { client.move(ids, first.id) }
        assertEquals(ids.toSet(), client.listFiles().map { it.id }.toSet())
        assertTrue(api.mounts().resolve(first).files.isEmpty())
        assertTrue(storage.relay.objects.isEmpty())
    }

    @Test fun changeDuringVerificationStopsAtomicSourceDeletion() = withStorage { client, api, storage ->
        val file = client.createTextFile(null, "notes", "keep")
        val verified = java.util.concurrent.atomic.AtomicBoolean()
        storage.onVerify = { verified.set(true) }
        val conflict = assertThrows(StatusException::class.java) {
            client.move(listOf(file.id), first.id) {
                if (verified.get() && api.mounts().resolve(first).files.isNotEmpty()) {
                    verified.set(false)
                    val current = api.mounts().resolve(first)
                    api.rename(current.config, current.file(current.files.single().id).id, "renamed")
                }
            }
        }
        assertEquals(409, conflict.status)
        assertEquals(file.id, client.listFiles().single().id)
        assertEquals("renamed", api.mounts().resolve(first).files.single().name)
    }
}
