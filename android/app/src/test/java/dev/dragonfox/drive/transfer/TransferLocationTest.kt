package dev.dragonfox.drive.transfer

import dev.dragonfox.drive.mounts.MountPath
import dev.dragonfox.drive.mounts.mounts
import dev.dragonfox.drive.mounts.mountPath
import dev.dragonfox.drive.mounts.resolve
import dev.dragonfox.drive.protocol.DriveClient
import dev.dragonfox.drive.protocol.DriveSession
import dev.dragonfox.drive.protocol.ExternalDecorationTest
import dev.dragonfox.drive.protocol.ExternalLibraries
import dev.dragonfox.drive.protocol.ExternalLibrary
import dev.dragonfox.drive.protocol.WireCrypto
import okhttp3.mockwebserver.MockWebServer
import org.junit.Assert.*
import org.junit.Test
import java.io.ByteArrayOutputStream
import java.io.IOException
import java.time.Instant

class TransferLocationTest {
    @Test fun mountedTreeImportAndReadStayInsideTheChosenLibrary() {
        MockWebServer().use { server ->
            val relay = ExternalDecorationTest.Relay()
            server.dispatcher = relay
            val client = DriveClient(DriveSession(server.url("/").toString(), "account", "test",
                WireCrypto.b64(ByteArray(32)), "token", "refresh")) {}
            val provider = ExternalLibraries(client)
            val library = ExternalLibrary("Archive", "https://example.test/dav/", mode = "relay")
            provider.save(library)
            val mount = MountPath(library.id)
            val location = TransferLocation(client, mount.id)
            assertTrue(location.hasFolder(mount.id))
            assertFalse(location.hasFolder(null))
            assertFalse(location.hasFolder("local"))
            assertFalse(location.hasFolder(mount.child("missing")))
            val album = location.createFolder(mount.id, "Album")
            val day = location.createFolder(album.id, "Day")
            val source = "Notes".toByteArray()
            val timestamp = Instant.parse("2026-01-01T12:00:00Z")
            val progress = mutableListOf<Long>()
            val saved = location.upload(day.id, "a.txt", "text/plain", timestamp,
                UploadSource(source.size.toLong()) { source.inputStream() }, {}, { progress.add(it) })
            assertEquals(source.size.toLong(), progress.last())
            assertEquals(day.id, saved.parentId)
            assertEquals(timestamp.toString(), saved.createdAt)
            assertEquals(1, relay.objects.size)
            val current = TransferLocation(client, saved.id)
            assertTrue(current.hasFolder(day.id))
            assertEquals(saved, current.files.single())
            val original = ByteArrayOutputStream()
            current.read(saved, {}) { original.write(it); true }
            assertArrayEquals(source, original.toByteArray())
            assertEquals(location.contentSha256(saved) {}, current.contentSha256(saved) {})
            val latest = provider.mounts().resolve(mount)
            provider.deleteSelected(latest.config, listOfNotNull(album.id.mountPath()?.itemId))
            assertTrue(relay.objects.isEmpty())
            assertTrue(provider.mounts().resolve(mount).folders.isEmpty())
            assertFalse(TransferLocation(client, day.id).hasFolder(day.id))
            assertThrows(IllegalArgumentException::class.java) { location.createFolder("local", "Blocked") }
            assertThrows(IOException::class.java) { TransferLocation(client, MountPath("removed").id) }
            repeat(server.requestCount) {
                assertTrue(server.takeRequest().path!!.startsWith("/api/external-libraries"))
            }
        }
    }
}
