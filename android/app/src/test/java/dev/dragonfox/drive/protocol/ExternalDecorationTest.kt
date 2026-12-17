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
import java.util.concurrent.ConcurrentHashMap
import javax.crypto.AEADBadTagException

class ExternalDecorationTest {
    private val key = ByteArray(32) { it.toByte() }

    private fun client(server: MockWebServer, master: String = WireCrypto.b64(key)): DriveClient =
        DriveClient(DriveSession(server.url("/").toString(), "account", "test", master, "token", "refresh")) {}

    private class Relay : Dispatcher() {
        val objects = ConcurrentHashMap<String, ByteArray>()
        @Volatile var row: JSONObject? = null
        @Volatile var failPart = -1

        override fun dispatch(request: RecordedRequest): MockResponse {
            val target = request.getHeader("X-DF-Target")
            if (target != null) {
                return when (request.method) {
                    "PUT" -> {
                        objects[target] = request.body.readByteArray()
                        MockResponse().setResponseCode(if (objects.size == failPart) 502 else 204)
                    }
                    "GET" -> objects[target]?.let { MockResponse().setBody(Buffer().write(it)) }
                        ?: MockResponse().setResponseCode(404)
                    "DELETE" -> MockResponse().setResponseCode(if (objects.remove(target) == null) 404 else 204)
                    else -> MockResponse().setResponseCode(405)
                }
            }
            if (request.method == "GET") return MockResponse().setBody(row?.let { JSONArray().put(it).toString() } ?: "[]")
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
            relay.objects["https://dav.example/root/dfx-$id-0.avi"] = video
            server.dispatcher = relay
            val api = ExternalLibraries(client(server, fixture.getString("masterKey")))
            val (library, files) = api.snapshot().entries.single()
            val expected = policy.copy(carrier = "avi", dense = dense)
            assertEquals(if (version == 4) expected.copy(minKiB = 80, meanKiB = 96, maxKiB = 112, stdKiB = 16)
                else expected, library.decoration)
            assertEquals(listOf("Trips", "京都"), library.folders.map { it.name })
            val file = files.single()
            assertEquals(fixture.getString("parentId"), file.parentId)
            assertEquals(fixture.getString("name"), file.name)
            val output = ByteArrayOutputStream()
            api.download(library, file, output)
            assertArrayEquals(WireCrypto.unb64(fixture.getString("plain")), output.toByteArray())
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
                assertEquals(requiredVersion, catalog().getInt("version"))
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
            assertEquals(2, catalog().getInt("version"))
            api.upload(latest(), "classic", "text/plain", bytes.inputStream())
            assertEquals(4, relay.objects.size)
            api.save(latest().copy(decoration = classic.copy(dense = true)))
            checkVersionGuard(3)
            api.save(latest().copy(decoration = bounded.copy(dense = true)))
            checkVersionGuard(4)
            api.upload(latest(), "dense", "text/plain", bytes.inputStream())
            assertEquals(6, relay.objects.size)
            assertEquals(2, relay.objects.values.count { it.size in (70 * 1024)..(74 * 1024) })
            api.save(latest().copy(decoration = null))
            checkVersionGuard(3) // Only the dense layout still requires a version guard.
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
            assertEquals(2, catalog().getInt("version"))
            api.delete(latest(), files.single { it.name == "classic" })
            assertEquals(1, catalog().getInt("version"))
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
            assertThrows(IllegalArgumentException::class.java) { api.remove(latest()) }
            assertThrows(IllegalArgumentException::class.java) { api.createFolder(latest(), "Sea", root.id) }
            assertThrows(IllegalArgumentException::class.java) { api.deleteFolder(latest(), root.id) }

            val plain = ByteArray(75000) { (it * 3).toByte() }
            api.upload(latest(), "Private.jpg", "image/jpeg", plain.inputStream(), sub.id)
            val file = api.snapshot().values.single().single()
            assertEquals(sub.id, file.parentId)
            assertEquals(3, relay.objects.size)
            for (i in 0..2) {
                val bytes = relay.objects.getValue("https://store.example/root/dfx-${file.id}-$i.pdf")
                assertEquals(65648, bytes.size)
                assertEquals("%PDF-", String(bytes, 0, 5, Charsets.US_ASCII))
            }
            val row = relay.row!!
            val catalog = JSONObject(WireCrypto.open(key, WireCrypto.unb64(row.getString("ciphertext")),
                WireCrypto.unb64(row.getString("nonce")), "dragonfox.external.v1:${initial.id}".toByteArray()).decodeToString())
            assertEquals(2, catalog.getInt("version"))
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
            val part = relay.objects.getValue("https://store.example/root/dfx-${file.id}-1.pdf")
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
                secretKey = "secret", decoration = policy.copy(carrier = "png")))
            val library = api.snapshot().keys.single()
            val bytes = ByteArray(45000) { it.toByte() }
            api.upload(library, "a/b.png", "image/png", bytes.inputStream())
            val file = api.snapshot().values.single().single()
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
