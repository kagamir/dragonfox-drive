package dev.dragonfox.drive.sync

import dev.dragonfox.drive.mounts.MountPath
import dev.dragonfox.drive.mounts.mounts
import dev.dragonfox.drive.protocol.DriveClient
import dev.dragonfox.drive.protocol.DriveSession
import dev.dragonfox.drive.protocol.ExternalDecorationTest
import dev.dragonfox.drive.protocol.ExternalLibraries
import dev.dragonfox.drive.protocol.ExternalLibrary
import dev.dragonfox.drive.protocol.StatusException
import dev.dragonfox.drive.protocol.WireCrypto
import okhttp3.mockwebserver.MockWebServer
import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.IOException
import java.util.concurrent.CancellationException

class SyncTargetTest {
    @get:Rule val temp = TemporaryFolder()
    private val cache = mutableMapOf<Pair<String, String>, String>()
    private val dav = ExternalLibrary("Archive", "https://dav.example/root/", mode = "relay")
    private val s3 = ExternalLibrary("Photos", "https://s3.example", protocol = "s3", mode = "relay",
        bucket = "photos", prefix = "mobile", accessKey = "key", secretKey = "secret")

    private fun target(client: DriveClient, id: String) =
        SyncTarget(client, id) { key, version, read -> cache.getOrPut(key to version, read) }

    private fun withLibrary(library: ExternalLibrary, test: (DriveClient, ExternalDecorationTest.Relay) -> Unit) {
        MockWebServer().use { server ->
            val relay = ExternalDecorationTest.Relay()
            server.dispatcher = relay
            val client = DriveClient(DriveSession(server.url("/").toString(), "account", "test",
                WireCrypto.b64(ByteArray(32)), "token", "refresh")) {}
            ExternalLibraries(client).save(library)
            test(client, relay)
            repeat(server.requestCount) {
                assertTrue(server.takeRequest().path!!.startsWith("/api/external-libraries"))
            }
        }
    }

    @Test fun backsUpUnderRootAndSubfolderAndSkipsOnlyMatchingContent() {
        val file = temp.newFile("photo.jpg")
        val path = listOf("DCIM", "旅行")
        for (lib in listOf(dav, s3)) withLibrary(lib) { client, relay ->
            file.writeText("abc")
            val provider = ExternalLibraries(client)
            val mount = MountPath(lib.id)
            val parent = if (lib == dav) mount.id else {
                mount.child(provider.createFolder(provider.mounts().single().config, "Backup"))
            }
            assertEquals(1, SyncConfig(remoteFolderId = parent).workerLimit)
            val first = target(client, parent)
            assertFalse(first.matches(file, path, {}) { error("No initial match") })
            var sent = 0L
            first.upload(file, path, "image/jpeg", {}) { sent = it }
            assertEquals(file.length(), sent)
            val tree = provider.mounts().single()
            val camera = tree.folders.single { it.name == "DCIM" }
            assertEquals(parent, camera.parentId)
            val album = tree.folders.single { it.name == "旅行" }
            assertEquals(camera.id, album.parentId)
            val uploaded = tree.files.single()
            assertEquals(album.id, uploaded.parentId)
            assertNotNull(uploaded.createdAt)
            assertEquals("image/jpeg", uploaded.mime)
            assertTrue(cache.containsKey("remote:${uploaded.id}" to uploaded.revision))
            assertEquals(1, relay.objects.size)
            val second = target(client, parent)
            assertTrue(second.matches(file, path, { error("New uploads should have cached hashes") }) { digest(file) {} })
            assertFalse(second.matches(file, listOf("Other"), {}) { error("Wrong path") })
            cache.clear()
            assertTrue(second.matches(file, path, {}) { digest(file) {} })
            file.writeText("xyz")
            assertFalse(second.matches(file, path, {}) { digest(file) {} })
            second.upload(file, path, "image/jpeg", {}, {})
            assertTrue(target(client, parent).matches(file, path, {}) { digest(file) {} })
            assertEquals(2, relay.objects.size)
            assertEquals(tree.folders, provider.mounts().single().folders)
        }
    }

    @Test fun missingTargetsAndInterruptedWritesNeverFallBackToLocalOrCacheIncompleteFiles() {
        withLibrary(dav) { client, relay ->
            val mount = MountPath(dav.id)
            assertThrows(IOException::class.java) { target(client, MountPath(s3.id).id) }
            assertThrows(IllegalStateException::class.java) { target(client, mount.child("missing")) }
            val root = target(client, mount.id)
            val file = temp.newFile("a.bin").apply { writeText("contents") }
            relay.rejectNextCommit = true
            assertEquals(409, assertThrows(StatusException::class.java) {
                root.upload(file, emptyList(), "application/octet-stream", {}, {})
            }.status)
            assertThrows(CancellationException::class.java) {
                root.upload(file, emptyList(), "application/octet-stream", {}) { throw CancellationException() }
            }
            assertThrows(IllegalStateException::class.java) {
                root.upload(file, emptyList(), "application/octet-stream", {}) { file.appendText("changed") }
            }
            assertTrue(ExternalLibraries(client).mounts().single().files.isEmpty())
            assertTrue(relay.objects.isEmpty())
            assertTrue(cache.isEmpty())
        }
    }

    @Test fun cachedFileMarkedForDeletionDoesNotCountAsABackup() {
        withLibrary(dav) { client, relay ->
            val provider = ExternalLibraries(client)
            val parent = MountPath(dav.id).id
            val file = temp.newFile("photo.jpg").apply { writeText("abc") }
            target(client, parent).upload(file, emptyList(), "image/jpeg", {}, {})
            val (library, entries) = provider.snapshot().entries.single()
            relay.failDelete = true
            assertThrows(IOException::class.java) { provider.delete(library, entries.single()) }
            assertFalse(target(client, parent).matches(file, emptyList(), {}) { error("Tombstones must be skipped") })
        }
    }
}
