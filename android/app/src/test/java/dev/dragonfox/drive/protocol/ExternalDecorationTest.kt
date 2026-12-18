package dev.dragonfox.drive.protocol

import okhttp3.mockwebserver.Dispatcher
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.RecordedRequest
import okio.Buffer
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test
import java.io.ByteArrayOutputStream
import java.io.IOException
import java.time.Instant
import java.util.concurrent.ConcurrentHashMap
import javax.crypto.AEADBadTagException

class ExternalDecorationTest {
    private val key = ByteArray(32) { it.toByte() }

    private fun client(server: MockWebServer, master: String = WireCrypto.b64(key)): DriveClient =
        DriveClient(DriveSession(server.url("/").toString(), "account", "test", master, "token", "refresh")) {}

    internal class Relay : Dispatcher() {
        val objects = ConcurrentHashMap<String, ByteArray>()
        val collections = mutableListOf<String>()
        @Volatile var row: JSONObject? = null
        @Volatile var failPart = -1
        @Volatile var failDelete = false
        @Volatile var rejectNextCommit = false

        override fun dispatch(request: RecordedRequest): MockResponse {
            val target = request.getHeader("X-DF-Target")
            if (target != null) {
                return when (request.method) {
                    "POST" -> {
                        collections.add(target)
                        MockResponse().setResponseCode(204)
                    }
                    "PUT" -> {
                        objects[target] = request.body.readByteArray()
                        MockResponse().setResponseCode(if (objects.size == failPart) 502 else 204)
                    }
                    "GET" -> objects[target]?.let { MockResponse().setBody(Buffer().write(it)) }
                        ?: MockResponse().setResponseCode(404)
                    "DELETE" -> MockResponse().setResponseCode(when {
                        failDelete -> 502
                        objects.remove(target) == null -> 404
                        else -> 204
                    })
                    else -> MockResponse().setResponseCode(405)
                }
            }
            if (request.method == "GET") return MockResponse().setBody(row?.let { JSONArray().put(it).toString() } ?: "[]")
            if (rejectNextCommit) {
                rejectNextCommit = false
                return MockResponse().setResponseCode(409)
            }
            val body = JSONObject(request.body.readUtf8())
            val revision = body.getLong("expected_revision")
            if (revision != (row?.getLong("revision") ?: 0L)) return MockResponse().setResponseCode(409)
            row = body.put("id", request.path!!.substringAfterLast('/')).put("revision", revision + 1)
            return MockResponse().setBody(JSONObject().put("revision", revision + 1).toString())
        }
    }

    private val policy = DecorationPolicy(shape = true, meanKiB = 64, stdKiB = 0, carrier = "pdf")
    private val initial = ExternalLibrary("Test", "https://store.example/root", mode = "relay", decoration = policy)

    @Test fun readsWebCatalogAndWebPixelSamples() {
        readFixture(version = 2, dense = false)
        readFixture(version = 3, dense = true)
        readFixture(version = 4, dense = true)
        readFixture(version = 5, dense = true)
    }

    private fun readFixture(version: Int, dense: Boolean) {
        val fixture = javaClass.getResourceAsStream("/external-library-v$version.json")!!.bufferedReader().use { JSONObject(it.readText()) }
        val target = fixture.getInt("target")
        val carrier = fixture.getString("carrier")
        val cipher = WireCrypto.unb64(fixture.getString("chunk"))
        // Supply the original Web pixels with an Android-generated AVI shell and unused pixels.
        val video = Decoration.encodePart(carrier, target, ByteArray(cipher.size), dense)
        assertEquals(fixture.getInt("mediaSize"), video.size)
        WireCrypto.unb64(fixture.getString("firstPixels")).copyInto(video, 232)
        assertArrayEquals(cipher, Decoration.decodePart(carrier, target, video, cipher.size, dense))
        MockWebServer().use { server ->
            val relay = Relay()
            relay.row = fixture.getJSONObject("row")
            val id = fixture.getString("fileId")
            val base = if (version >= 5) "https://dav.example/root/dfx-${id.take(2)}" else "https://dav.example/root"
            relay.objects["$base/dfx-$id-0.avi"] = video
            server.dispatcher = relay
            val api = ExternalLibraries(client(server, fixture.getString("masterKey")))
            val (library, files) = api.snapshot().entries.single()
            val expected = policy.copy(carrier = "avi", dense = dense, flat = version >= 5)
            assertEquals(if (version >= 4) expected.copy(minKiB = 80, meanKiB = 96, maxKiB = 112, stdKiB = 16)
                else expected, library.decoration)
            assertEquals(if (version >= 5) fixture.getString("mountParentId") else null, library.mountParentId)
            assertEquals(listOf("Trips", "京都"), library.folders.map { it.name })
            val file = files.single()
            assertEquals(version >= 5, file.bucketed)
            assertEquals(fixture.getString("parentId"), file.parentId)
            assertEquals(fixture.getString("name"), file.name)
            val output = ByteArrayOutputStream()
            api.download(library, file, output)
            assertArrayEquals(WireCrypto.unb64(fixture.getString("plain")), output.toByteArray())
            // After the first v5 edit, files created by an older client must
            // still resolve to their original unbucketed paths.
            api.save(library.copy(name = "Mounted"))
            api.delete(api.snapshot().keys.single(), file)
            assertTrue(relay.objects.isEmpty())
        }
    }

    @Test fun denseAndClassicUploadsRemainReadableAfterDisablingDecoration() {
        MockWebServer().use { server ->
            val relay = Relay()
            server.dispatcher = relay
            val api = ExternalLibraries(client(server))
            fun latest() = api.snapshot().keys.single()
            val aad = "dragonfox.external.v1:${initial.id}".toByteArray()
            fun catalog(): JSONObject {
                val row = relay.row!!
                return JSONObject(WireCrypto.open(key, WireCrypto.unb64(row.getString("ciphertext")),
                    WireCrypto.unb64(row.getString("nonce")), aad).decodeToString())
            }
            fun checkVersionGuard(requiredVersion: Int) {
                assertEquals(5, catalog().getInt("version"))
                val actual = relay.row!!
                for (version in 1 until requiredVersion) {
                    val changed = catalog().put("version", version)
                    val sealed = WireCrypto.seal(key, changed.toString().toByteArray(), aad)
                    relay.row = JSONObject(actual.toString()).put("nonce", WireCrypto.b64(sealed.iv))
                        .put("ciphertext", WireCrypto.b64(sealed.bytes))
                    assertThrows(IllegalArgumentException::class.java) { api.snapshot() }
                    relay.row = actual
                }
            }
            val classic = policy.copy(carrier = "png")
            val bytes = ByteArray(100000) { (it % 251).toByte() }
            val bounded = classic.copy(meanKiB = 72, minKiB = 70, maxKiB = 74, stdKiB = 2048)
            api.save(initial.copy(decoration = bounded))
            assertEquals(bounded, latest().decoration)
            checkVersionGuard(4)
            api.save(latest().copy(decoration = classic))
            assertEquals(5, catalog().getInt("version"))
            api.upload(latest(), "classic", "text/plain", bytes.inputStream())
            assertEquals(4, relay.objects.size)
            api.save(latest().copy(decoration = classic.copy(dense = true)))
            checkVersionGuard(5)
            api.save(latest().copy(decoration = bounded.copy(dense = true)))
            checkVersionGuard(5)
            api.upload(latest(), "dense", "text/plain", bytes.inputStream())
            assertEquals(6, relay.objects.size)
            assertEquals(2, relay.objects.values.count { it.size in (70 * 1024)..(74 * 1024) })
            api.save(latest().copy(decoration = null))
            checkVersionGuard(5) // The files retain their own bucket and layout information.
            val rows = catalog().getJSONArray("files")
            assertFalse(rows.getJSONObject(0).getJSONObject("layout").has("dense"))
            assertTrue(rows.getJSONObject(1).getJSONObject("layout").getBoolean("dense"))
            val (library, files) = api.snapshot().entries.single()
            for (file in files) {
                val output = ByteArrayOutputStream()
                api.download(library, file, output)
                assertArrayEquals(bytes, output.toByteArray())
            }
            api.delete(library, files.single { it.name == "dense" })
            assertEquals(4, relay.objects.size)
            assertEquals(5, catalog().getInt("version"))
            api.delete(latest(), files.single { it.name == "classic" })
            assertEquals(5, catalog().getInt("version"))
            assertTrue(relay.objects.isEmpty())
        }
    }

    @Test fun localPolicyUsesTheSignedInAccount() {
        MockWebServer().use { server ->
            val api = client(server)
            server.enqueue(MockResponse().setBody(DecorationPolicy().toJson().toString()))
            server.enqueue(MockResponse().setBody(policy.toJson().toString()))
            assertEquals(DecorationPolicy(), api.storageDecoration())
            assertEquals(policy, api.storageDecoration(policy))
            assertEquals("GET", server.takeRequest().method)
            val write = server.takeRequest()
            assertEquals("PUT", write.method)
            assertEquals("/api/storage-decoration", write.path)
            assertEquals("Bearer token", write.getHeader("Authorization"))
            assertEquals(policy, DecorationPolicy.fromJson(JSONObject(write.body.readUtf8())))
        }
    }

    @Test fun decoratedFilesKeepTheirLayoutAfterSettingsChangeAndDirectoriesStayLogical() {
        MockWebServer().use { server ->
            val relay = Relay()
            server.dispatcher = relay
            val api = ExternalLibraries(client(server))
            fun latest() = api.snapshot().keys.single()
            api.save(initial)
            api.createFolder(latest(), "旅行")
            val root = latest().folders.single()
            api.createFolder(latest(), "Sea", root.id)
            val sub = latest().folders.last()
            assertEquals(root.id, sub.parentId)
            assertTrue(relay.objects.isEmpty())
            assertThrows(IllegalArgumentException::class.java) { api.save(latest().copy(endpoint = "https://other.example")) }
            assertThrows(IllegalArgumentException::class.java) { api.createFolder(latest(), "Sea", root.id) }
            assertThrows(IllegalArgumentException::class.java) { api.deleteFolder(latest(), root.id) }

            val plain = ByteArray(75000) { (it * 3).toByte() }
            api.upload(latest(), "Private.jpg", "image/jpeg", plain.inputStream(), sub.id)
            val file = api.snapshot().values.single().single()
            assertEquals(sub.id, file.parentId)
            val base = "https://store.example/root/dfx-${file.id.take(2)}"
            assertEquals(listOf(base), relay.collections)
            assertEquals(3, relay.objects.size)
            for (i in 0..2) {
                val bytes = relay.objects.getValue("$base/dfx-${file.id}-$i.pdf")
                assertEquals(65648, bytes.size)
                assertEquals("%PDF-", String(bytes, 0, 5, Charsets.US_ASCII))
            }
            val row = relay.row!!
            val catalog = JSONObject(WireCrypto.open(key, WireCrypto.unb64(row.getString("ciphertext")),
                WireCrypto.unb64(row.getString("nonce")), "dragonfox.external.v1:${initial.id}".toByteArray()).decodeToString())
            assertEquals(5, catalog.getInt("version"))
            assertTrue(catalog.getJSONArray("files").getJSONObject(0).getBoolean("bucketed"))
            assertFalse(catalog.getJSONArray("folders").getJSONObject(0).has("parentId"))
            assertEquals("[65648,65648,65648]", catalog.getJSONArray("files").getJSONObject(0)
                .getJSONObject("layout").getJSONArray("targets").toString())
            assertThrows(IllegalArgumentException::class.java) { api.deleteFolder(latest(), sub.id) }
            api.save(latest().copy(decoration = null))
            val changed = latest()
            assertEquals(listOf(root, sub), changed.folders)
            val output = ByteArrayOutputStream()
            api.download(changed, file, output)
            assertArrayEquals(plain, output.toByteArray())
            val part = relay.objects.getValue("$base/dfx-${file.id}-1.pdf")
            part[1024] = (part[1024].toInt() xor 1).toByte()
            assertThrows(AEADBadTagException::class.java) { api.download(changed, file, ByteArrayOutputStream()) }
            api.delete(changed, file)
            assertTrue(relay.objects.isEmpty())
            api.deleteFolder(latest(), sub.id)
            api.deleteFolder(latest(), root.id)
            assertTrue(latest().folders.isEmpty())
        }
    }

    @Test fun pngObjectsRoundTripThroughS3RelayWithASingleFlatPrefix() {
        MockWebServer().use { server ->
            val relay = Relay()
            server.dispatcher = relay
            val api = ExternalLibraries(client(server))
            api.save(initial.copy(protocol = "s3", bucket = "bucket", prefix = "prefix", accessKey = "access",
                secretKey = "secret", decoration = policy.copy(carrier = "png", flat = true)))
            val library = api.snapshot().keys.single()
            val bytes = ByteArray(45000) { it.toByte() }
            api.upload(library, "a/b.png", "image/png", bytes.inputStream())
            val file = api.snapshot().values.single().single()
            assertFalse(file.bucketed)
            assertEquals(2, relay.objects.size)
            for (i in 0..1) {
                val png = relay.objects.getValue("https://store.example/root/bucket/prefix/dfx-${file.id}-$i.png")
                assertEquals(65889, png.size)
                assertEquals("PNG", String(png, 1, 3, Charsets.US_ASCII))
            }
            val output = ByteArrayOutputStream()
            api.download(library, file, output)
            assertArrayEquals(bytes, output.toByteArray())
            api.delete(library, file)
            assertTrue(relay.objects.isEmpty())
            api.save(api.snapshot().keys.single().copy(decoration = null))
            api.upload(api.snapshot().keys.single(), "test", "text/plain", bytes.inputStream())
            val raw = api.snapshot().values.single().single()
            assertTrue(raw.bucketed)
            assertTrue(relay.collections.isEmpty())
            assertEquals("https://store.example/root/bucket/prefix/dfx-${raw.id.take(2)}/dfx-${raw.id}-0", relay.objects.keys.single())
            api.delete(library, raw)
            assertTrue(relay.objects.isEmpty())
        }
    }

    @Test fun shapedObjectsNeverShareCiphertextAcrossGcmChunks() {
        MockWebServer().use { server ->
            val relay = Relay()
            server.dispatcher = relay
            val api = ExternalLibraries(client(server))
            api.save(initial.copy(decoration = policy.copy(carrier = "raw", meanKiB = 2048)))
            val library = api.snapshot().keys.single()
            for (size in listOf(0, externalChunkSize + 1)) {
                val bytes = ByteArray(size) { (it % 251).toByte() }
                api.upload(library, "sample", "application/octet-stream", bytes.inputStream())
                val file = api.snapshot().values.single().single()
                // 4 MiB + a 16-byte tag requires three 2 MiB objects, then a separate final chunk.
                assertEquals(if (size == 0) 1 else 4, relay.objects.size)
                assertTrue(relay.objects.values.all { it.size == 2048 * 1024 })
                val output = ByteArrayOutputStream()
                api.download(library, file, output)
                assertArrayEquals(bytes, output.toByteArray())
                api.delete(library, file)
                assertTrue(relay.objects.isEmpty())
            }
        }
    }

    @Test fun interruptedMultipartUploadCleansAllAttemptedObjects() {
        MockWebServer().use { server ->
            val relay = Relay().apply { failPart = 2 }
            server.dispatcher = relay
            val api = ExternalLibraries(client(server))
            api.save(initial)
            assertThrows(IOException::class.java) {
                api.upload(initial, "private", "text/plain", ByteArray(66000).inputStream())
            }
            assertTrue(relay.objects.isEmpty())
            assertTrue(api.snapshot().values.single().isEmpty())
        }
    }

    @Test fun mountedFolderChangesSurviveSettingsEditsAndKeepBothPhysicalLayoutsReadable() {
        MockWebServer().use { server ->
            val relay = Relay()
            server.dispatcher = relay
            val api = ExternalLibraries(client(server))
            fun latest() = api.snapshot().keys.single()
            val parent = java.util.UUID.randomUUID().toString()
            api.save(initial.copy(mountParentId = parent, decoration = null))
            val root = api.createFolder(latest(), "Trips")
            val sub = api.createFolder(latest(), "Kyoto", root)
            val dest = api.createFolder(latest(), "Photos")
            val createdAt = Instant.parse("2026-05-01T12:13:00Z")
            val content = "text".toByteArray()
            val first = api.upload(latest(), "entry.txt", "text/plain", content.inputStream(), sub, createdAt)
            assertEquals(createdAt.toString(), first.createdAt)
            assertTrue(first.bucketed)
            api.setFolderType(latest(), root, FolderType.PHOTOS)
            api.setFolderType(latest(), null, FolderType.NORMAL)
            api.save(latest().copy(name = "Mounted", decoration = DecorationPolicy(flat = true)))
            val second = api.upload(latest(), "flat.txt", "text/plain", content.inputStream())
            assertFalse(second.bucketed)
            assertEquals(1, relay.collections.size)
            assertEquals(20, relay.objects.getValue("https://store.example/root/dfx-${second.id}-0").size)
            val originalPaths = relay.objects.keys.toSet()
            val stale = latest()
            api.rename(stale, first.id, "new.txt")
            assertThrows(StatusException::class.java) { api.rename(stale, root, "Ignored") }
            assertThrows(IllegalArgumentException::class.java) { api.rename(latest(), root, "Photos") }
            assertThrows(IllegalArgumentException::class.java) { api.move(latest(), listOf(root), sub) }
            assertThrows(IllegalArgumentException::class.java) { api.move(latest(), listOf(first.id, "unknown"), root) }
            api.rename(latest(), root, "Albums")
            api.move(latest(), listOf(root, second.id), dest)
            val (lib, files) = api.snapshot().entries.single()
            assertEquals(parent, lib.mountParentId)
            assertEquals(FolderType.NORMAL, lib.viewMode)
            assertEquals(ExternalFolder(root, "Albums", dest, FolderType.PHOTOS), lib.folders.single { it.id == root })
            assertEquals("new.txt", files.single { it.id == first.id }.name)
            assertEquals(dest, files.single { it.id == second.id }.parentId)
            assertEquals(originalPaths, relay.objects.keys)
            for (file in files) {
                val output = ByteArrayOutputStream()
                api.download(lib, file, output)
                assertArrayEquals(content, output.toByteArray())
            }
            api.move(lib, listOf(second.id), null)
            assertNull(api.snapshot().values.single().single { it.id == second.id }.parentId)
            api.setFolderType(latest(), null, FolderType.AUTO)
            assertEquals(FolderType.AUTO, latest().viewMode)
        }
    }

    @Test fun batchRemovalChecksRevisionAndCanResumeRecursiveDeletionAfterInterruption() {
        MockWebServer().use { server ->
            val relay = Relay()
            server.dispatcher = relay
            val api = ExternalLibraries(client(server))
            fun latest() = api.snapshot().keys.single()
            fun upload(name: String, parent: String? = null) =
                api.upload(latest(), name, "text/plain", name.byteInputStream(), parent)
            api.save(initial.copy(decoration = null))
            val root = api.createFolder(latest(), "Root")
            val sub = api.createFolder(latest(), "Sub", root)
            val kept = upload("kept")
            val other = upload("other")
            val stale = latest()
            val nested = upload("nested", sub)
            val ids = listOf(root, other.id)
            assertThrows(StatusException::class.java) { api.deleteSelected(stale, ids) }
            assertThrows(IllegalArgumentException::class.java) { api.deleteSelected(latest(), ids + "unknown") }
            assertEquals(3, relay.objects.size)
            relay.failDelete = true
            assertThrows(IOException::class.java) { api.deleteSelected(latest(), ids) }
            val (retry, files) = api.snapshot().entries.single()
            assertEquals(2, retry.folders.size)
            assertEquals(setOf(other.id, nested.id), files.filter { it.deleting }.map { it.id }.toSet())
            relay.failDelete = false
            api.deleteSelected(retry, ids)
            assertEquals(kept, api.snapshot().values.single().single())
            assertTrue(latest().folders.isEmpty())
            assertEquals(1, relay.objects.size)
        }
    }

    @Test fun textReplacementUsesNewObjectsAndDoesNotRollbackPublishedDataOnCleanupFailure() {
        MockWebServer().use { server ->
            val relay = Relay()
            server.dispatcher = relay
            val api = ExternalLibraries(client(server))
            fun latest() = api.snapshot().keys.single()
            api.save(initial.copy(decoration = null))
            val old = api.upload(latest(), "note", "text/plain", "hello".byteInputStream())
            val stale = latest()
            api.save(stale.copy(decoration = DecorationPolicy(flat = true)))
            assertThrows(StatusException::class.java) { api.replaceText(stale, old, "stale") }
            relay.rejectNextCommit = true
            assertThrows(StatusException::class.java) { api.replaceText(latest(), old, "conflict") }
            assertEquals(old, api.snapshot().values.single().single())
            assertEquals(1, relay.objects.size)
            relay.failDelete = true
            val updated = api.replaceText(latest(), old, "changed")
            assertNotEquals(old.id, updated.id)
            assertEquals(old.createdAt, updated.createdAt)
            assertFalse(updated.bucketed)
            val (current, files) = api.snapshot().entries.single()
            assertEquals(updated, files.single { !it.deleting })
            assertEquals(old.copy(deleting = true), files.single { it.deleting })
            relay.failDelete = false
            api.delete(current, old)
            assertEquals(1, relay.objects.size)
            val output = ByteArrayOutputStream()
            api.download(latest(), updated, output)
            assertEquals("changed", output.toString("UTF-8"))
            val final = api.replaceText(latest(), updated, "complete")
            assertEquals(final, api.snapshot().values.single().single())
            assertEquals(1, relay.objects.size)
        }
    }

    @Test fun rejectsInvalidV5FieldsAndCanSkipUnreadableCatalogsWithoutHidingRequestFailures() {
        MockWebServer().use { server ->
            val relay = Relay()
            server.dispatcher = relay
            val api = ExternalLibraries(client(server))
            assertThrows(IllegalArgumentException::class.java) { api.save(initial.copy(mountParentId = "../external")) }
            api.save(initial)
            api.createFolder(api.snapshot().keys.single(), "folder")
            api.upload(initial, "file", "text/plain", "data".byteInputStream())
            val aad = "dragonfox.external.v1:${initial.id}".toByteArray()
            val row = relay.row!!
            val data = WireCrypto.open(key, WireCrypto.unb64(row.getString("ciphertext")),
                WireCrypto.unb64(row.getString("nonce")), aad).decodeToString()
            fun reject(change: (JSONObject) -> Unit) {
                val altered = JSONObject(data).apply(change)
                val sealed = WireCrypto.seal(key, altered.toString().toByteArray(), aad)
                relay.row = JSONObject(row.toString()).put("nonce", WireCrypto.b64(sealed.iv))
                    .put("ciphertext", WireCrypto.b64(sealed.bytes))
                assertThrows(IllegalArgumentException::class.java) { api.snapshot() }
            }
            reject { it.getJSONObject("config").put("mountParentId", JSONObject.NULL) }
            reject { it.getJSONObject("config").put("mountParentId", "not-a-uuid") }
            reject { it.getJSONObject("config").put("viewMode", "auto") }
            reject { it.getJSONArray("folders").getJSONObject(0).put("viewMode", false) }
            reject { it.getJSONArray("files").getJSONObject(0).put("bucketed", "true") }
            reject { it.getJSONObject("config").getJSONObject("decoration").put("flat", 1) }
            reject { it.put("version", 4) }
            val invalid = relay.row!!
            server.dispatcher = okhttp3.mockwebserver.QueueDispatcher()
            server.enqueue(MockResponse().setBody(JSONArray().put(invalid).put(row).toString()))
            var skipped = 0
            assertEquals(initial.id, api.snapshot { skipped++ }.keys.single().id)
            assertEquals(1, skipped)
            server.enqueue(MockResponse().setResponseCode(500))
            assertThrows(StatusException::class.java) { api.snapshot { skipped++ } }
            assertEquals(1, skipped)
        }
    }

    @Test fun malformedLayoutsAndFolderCyclesAreRejected() {
        for ((carrier, dense) in listOf("raw" to true, "png" to 1, "png" to "false", "png" to JSONObject.NULL)) {
            val layout = JSONObject().put("carrier", carrier).put("dense", dense).put("targets", JSONArray().put(65536))
            assertThrows(IllegalArgumentException::class.java) { ExternalLayout.read(JSONObject().put("layout", layout), 0) }
        }
        fun read(size: Long, vararg sizes: Number) = ExternalLayout.read(JSONObject().put("layout",
            JSONObject().put("carrier", "raw").put("targets", JSONArray(sizes.toList()))), size)
        assertThrows(IllegalArgumentException::class.java) { read(0) }
        assertThrows(IllegalArgumentException::class.java) { read(0, 65536.5) }
        assertThrows(IllegalArgumentException::class.java) { read(0, 65536, 65536) }
        assertThrows(IllegalArgumentException::class.java) { read(65536, 65536) }
        // An authenticated 4 MiB chunk takes two raw parts. Its final part must not consume the next chunk.
        val max = 4 * 1024 * 1024
        assertThrows(IllegalArgumentException::class.java) { read(max + 1L, max, max) }
        assertEquals(3, read(max + 1L, max, max, max)!!.targets.size)
        val one = ExternalFolder("a".repeat(32), "one", "b".repeat(32))
        val two = ExternalFolder("b".repeat(32), "two", one.id)
        for (folders in listOf(listOf(one), listOf(one, two))) {
            val catalog = JSONObject().put("folders", JSONArray(folders.map { it.json() }))
            assertThrows(IllegalArgumentException::class.java) { readExternalFolders(catalog) }
        }
        for (name in listOf(" ", ".", "..", "a/b", "x\u0085", "x\u009f", "z".repeat(256))) {
            assertFalse(validExternalFolderName(name))
        }
    }
}
