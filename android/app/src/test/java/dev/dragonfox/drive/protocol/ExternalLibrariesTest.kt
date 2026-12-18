package dev.dragonfox.drive.protocol

import dev.dragonfox.drive.ui.sameConnection
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.OkHttpClient
import okhttp3.Protocol
import okhttp3.Response
import okhttp3.ResponseBody.Companion.toResponseBody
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
import java.time.Instant
import java.util.UUID
import javax.crypto.AEADBadTagException

class ExternalLibrariesTest {
    private val master = ByteArray(32) { it.toByte() }

    private fun libraries(server: MockWebServer, key: String = WireCrypto.b64(master)): ExternalLibraries {
        val session = DriveSession(server.url("/").toString(), "account", "test", key, "dragonfox-token", "refresh")
        return ExternalLibraries(DriveClient(session) {})
    }

    private val dav = ExternalLibrary("Archive", "https://dav.example/root/", mode = "relay",
        username = "user", password = "pass")

    @Test fun deleteOnlyRetiresTheExpectedCatalogAndRequiresNoContent() {
        MockWebServer().use { server ->
            val api = libraries(server)
            val saved = dav.copy(revision = 9, fileCount = 12)
            server.enqueue(MockResponse().setResponseCode(409))
            assertEquals(409, assertThrows(StatusException::class.java) { api.remove(saved) }.status)
            server.enqueue(MockResponse().setResponseCode(200))
            assertThrows(java.io.IOException::class.java) { api.remove(saved) }
            server.enqueue(MockResponse().setResponseCode(204))
            api.remove(saved.copy(disconnected = true))
            assertEquals(3, server.requestCount)
            repeat(3) {
                val request = server.takeRequest()
                assertEquals("DELETE", request.method)
                assertEquals("/api/external-libraries/${saved.id}?revision=9", request.path)
                assertNull(request.getHeader("X-DF-Target"))
                assertEquals(0L, request.bodySize)
            }
        }
    }

    @Test fun disconnectIsRevisionGuardedAndCannotFallBackToDeletingTheCatalog() {
        MockWebServer().use { server ->
            val api = libraries(server)
            val old = dav.copy(revision = 9, fileCount = 12)
            server.enqueue(MockResponse().setResponseCode(405))
            assertEquals(405, assertThrows(StatusException::class.java) { api.setDisconnected(old, true) }.status)
            val request = server.takeRequest()
            assertEquals("PATCH", request.method)
            assertEquals("/api/external-libraries/${old.id}", request.path)
            assertNull(request.getHeader("X-DF-Target"))
            val body = JSONObject(request.body.readUtf8())
            assertEquals(setOf("expected_revision", "disconnected"), body.keys().asSequence().toSet())
            assertEquals(9L, body.getLong("expected_revision"))
            assertTrue(body.getBoolean("disconnected"))
            assertEquals(1, server.requestCount)
            for (bad in listOf(
                """{"revision":9,"disconnected":true}""", """{"revision":10,"disconnected":false}""",
                """{"revision":10.5,"disconnected":true}""", """{"revision":"10","disconnected":true}""",
                """{"revision":10,"disconnected":"true"}""", """{"revision":10}""",
            )) {
                server.enqueue(MockResponse().setBody(bad))
                assertThrows(java.io.IOException::class.java) { api.setDisconnected(old, true) }
            }
        }
    }

    private class ProbeRelay : Dispatcher() {
        @Volatile var bytes = ByteArray(0)
        var alterRead = false
        var rejectDelete = false
        var rejectWrite: String? = null

        override fun dispatch(request: RecordedRequest): MockResponse {
            fun error(code: String) = MockResponse().setResponseCode(502)
                .setBody("""{"storage_error":"$code","error":"untrusted detail"}""")
            if (request.path != "/api/external-libraries/probe/object") return MockResponse().setResponseCode(400)
            return when (request.method) {
                "PUT" -> {
                    rejectWrite?.let { return error(it) }
                    bytes = request.body.readByteArray()
                    MockResponse().setResponseCode(204)
                }
                "GET" -> {
                    val result = bytes.copyOf()
                    if (alterRead) result[0] = result[0].inc()
                    MockResponse().setBody(Buffer().write(result))
                }
                "DELETE" -> if (rejectDelete) error("forbidden") else MockResponse().setResponseCode(204)
                else -> MockResponse().setResponseCode(405)
            }
        }
    }

    @Test fun probesUnsavedWebDavAndS3WithoutPublishingCatalogEntries() {
        val s3 = ExternalLibrary("Photos", "https://s3.example", mode = "relay", protocol = "s3",
            bucket = "bucket", prefix = "A B", accessKey = "key", secretKey = "secret",
            decoration = DecorationPolicy(carrier = "png"))
        MockWebServer().use { server ->
            val relay = ProbeRelay()
            server.dispatcher = relay
            val api = libraries(server)
            for (config in listOf(dav, s3)) {
                val before = server.requestCount
                api.testConnection(config)
                assertEquals(before + 3, server.requestCount)
                val calls = List(3) { server.takeRequest() }
                assertEquals(listOf("PUT", "GET", "DELETE"), calls.map { it.method })
                val target = calls.map { it.getHeader("X-DF-Target")!! }.distinct().single()
                val auth = calls.map { it.getHeader("X-DF-Authorization")!! }
                assertTrue(calls.all { it.getHeader("Authorization") == "Bearer dragonfox-token" })
                if (config == dav) {
                    assertTrue(target.matches(Regex("https://dav[.]example/root/dfx-test-[a-f0-9]{32}")))
                    assertTrue(auth.all { it == "Basic dXNlcjpwYXNz" })
                    assertEquals(32, relay.bytes.size)
                } else {
                    assertTrue(target.matches(Regex("https://s3[.]example/bucket/A%20B/dfx-test-[a-f0-9]{32}[.]png")))
                    assertTrue(auth.all { it.startsWith("AWS4-HMAC-SHA256 Credential=key/") })
                    assertEquals(3, auth.distinct().size)
                    assertEquals(Decoration.geometry("png", 65536).size, relay.bytes.size)
                    assertEquals("PNG", String(relay.bytes, 1, 3, Charsets.US_ASCII))
                }
            }
        }
    }

    @Test fun probeRejectsCorruptReadsAndReportsAnyLeftoverWithoutMaskingTheFirstError() {
        for ((corrupt, denied) in listOf(true to false, true to true, false to true)) {
            MockWebServer().use { server ->
                server.dispatcher = ProbeRelay().apply { alterRead = corrupt; rejectDelete = denied }
                val e = assertThrows(ExternalStorageException::class.java) { libraries(server).testConnection(dav) }
                assertEquals(if (corrupt) "invalid_data" else "forbidden", e.code)
                assertEquals(if (corrupt) "GET" else "DELETE", e.method)
                assertEquals(3, server.requestCount)
                val calls = List(3) { server.takeRequest() }
                assertEquals("DELETE", calls.last().method)
                val target = calls.map { it.getHeader("X-DF-Target")!! }.distinct().single()
                assertEquals(if (denied) target.substringAfterLast('/') else null, e.leftover)
            }
        }
    }

    @Test fun relayErrorsDoNotTriggerSessionRefreshOrCatalogConflictHandling() {
        for (code in listOf("auth", "path", "timeout", "redirect")) {
            MockWebServer().use { server ->
                server.dispatcher = ProbeRelay().apply { rejectWrite = code }
                val e = assertThrows(ExternalStorageException::class.java) { libraries(server).testConnection(dav) }
                assertEquals(code, e.code)
                assertEquals("PUT", e.method)
                assertFalse(e.toString().contains("untrusted detail"))
                val calls = List(server.requestCount) { server.takeRequest() }
                assertTrue(calls.all { it.path == "/api/external-libraries/probe/object" })
                if (code == "timeout") assertEquals(listOf("PUT", "DELETE"), calls.map { it.method })
            }
        }
        MockWebServer().use { server ->
            server.enqueue(MockResponse().setResponseCode(409))
            val e = assertThrows(StatusException::class.java) { libraries(server).save(dav) }
            assertEquals(409, e.status)
        }
    }

    @Test fun probeCacheIgnoresDisplayNameAndPaddingButTracksRequestChanges() {
        assertTrue(dav.sameConnection(dav.copy(name = "New", region = "", decoration = DecorationPolicy(shape = true))))
        assertFalse(dav.sameConnection(dav.copy(mode = "direct")))
        assertFalse(dav.sameConnection(dav.copy(password = "changed")))
        val png = DecorationPolicy(carrier = "png")
        assertFalse(dav.sameConnection(dav.copy(decoration = png)))
        assertFalse(dav.copy(decoration = png).sameConnection(dav.copy(decoration = png.copy(dense = true))))
        val s3 = dav.copy(protocol = "s3", prefix = "photos")
        assertFalse(s3.sameConnection(s3.copy(prefix = "other")))
        assertFalse(s3.sameConnection(s3.copy(secretKey = "changed")))
    }

    @Test fun deleteDistinguishesMissingLibrariesFromMissingObjects() {
        MockWebServer().use { server ->
            val session = DriveSession(server.url("/").toString(), "account", "test", WireCrypto.b64(master), "token", "refresh")
            val transport = ExternalTransport(DriveClient(session) {})
            fun delete(code: String) {
                server.enqueue(MockResponse().setResponseCode(404).setBody("""{"storage_error":"$code"}"""))
                transport.transfer(dav, "DELETE", "1".repeat(32), 0)
            }
            delete("missing")
            val error = assertThrows(ExternalStorageException::class.java) { delete("library_missing") }
            assertEquals("library_missing", error.code)
        }
    }

    @Test fun directWebDavCreatesOnlyTheGeneratedBucketAndAcceptsAnExistingCollection() {
        MockWebServer().use { server ->
            val session = DriveSession(server.url("/").toString(), "account", "test", WireCrypto.b64(master), "token", "refresh")
            val statuses = ArrayDeque(listOf(201, 405, 403))
            val direct = OkHttpClient.Builder().addInterceptor { chain ->
                val request = chain.request()
                assertEquals("MKCOL", request.method)
                assertEquals("https://dav.example/root/dfx-9e", request.url.toString())
                assertEquals("Basic dXNlcjpwYXNz", request.header("Authorization"))
                assertNull(request.header("X-DF-Target"))
                assertNull(request.body)
                Response.Builder().request(request).protocol(Protocol.HTTP_1_1)
                    .code(statuses.removeFirst()).message("WebDAV").body("".toResponseBody()).build()
            }.build()
            val transport = ExternalTransport(DriveClient(session) {}, direct)
            val config = dav.copy(mode = "direct")
            val id = "9e" + "a".repeat(30)
            repeat(2) { transport.ensureBucket(config, id) }
            val denied = assertThrows(ExternalStorageException::class.java) { transport.ensureBucket(config, id) }
            assertEquals("forbidden", denied.code)
            assertThrows(IllegalArgumentException::class.java) { transport.ensureBucket(config, "../") }
            assertEquals(0, server.requestCount)
        }
    }

    @Test fun opensSharedWebCryptoFixtureAndRejectsCatalogSubstitution() {
        val fixture = javaClass.getResourceAsStream("/external-library-v1.json")!!.bufferedReader().use { JSONObject(it.readText()) }
        val row = fixture.getJSONObject("row")
        val listing = JSONArray().put(row).toString()
        MockWebServer().use { server ->
            server.enqueue(MockResponse().setBody(listing))
            server.enqueue(MockResponse().setBody(listing))
            server.enqueue(MockResponse().setBody(Buffer().write(WireCrypto.unb64(fixture.getString("chunk")))))
            val external = libraries(server, fixture.getString("masterKey"))
            val (lib, files) = external.snapshot().entries.single()
            val file = files.single()
            assertEquals(fixture.getString("name"), file.name)
            assertEquals(fixture.getString("fileId"), file.id)
            val output = ByteArrayOutputStream()
            external.download(lib, file, output)
            assertArrayEquals(WireCrypto.unb64(fixture.getString("plain")), output.toByteArray())
            val altered = JSONArray().put(row.put("id", UUID.randomUUID().toString()))
            server.enqueue(MockResponse().setBody(altered.toString()))
            assertThrows(AEADBadTagException::class.java) { external.snapshot() }
        }
    }

    @Test fun sigV4MatchesIndependentReferenceAndObjectPathsEscapeSegments() {
        val config = ExternalLibrary(name = "bucket", endpoint = "https://example.test/api/%E9%9B%AA",
            protocol = "s3", bucket = "bucket", prefix = "A B/100%/plus+", accessKey = "EXAMPLE", secretKey = "secret")
        val id = "a".repeat(32)
        assertEquals("/api/%E9%9B%AA/bucket/A%20B/100%25/plus%2B/dfx-$id-12", externalUrl(config, id, 12).encodedPath)
        assertEquals("/api/%E9%9B%AA/bucket/A%20B/100%25/plus%2B/dfx-aa/dfx-$id-12.png",
            externalUrl(config, id, 12, "png", bucketed = true).encodedPath)
        val url = "https://example.test/bucket/folder%20name/file".toHttpUrl()
        val headers = externalHeaders(config, url, "GET", null, Instant.parse("2024-05-15T12:34:56Z"))
        assertEquals("AWS4-HMAC-SHA256 Credential=EXAMPLE/20240515/us-east-1/s3/aws4_request, " +
            "SignedHeaders=host;x-amz-content-sha256;x-amz-date, Signature=691cc4461d530d09d061792bcc2f2c3e43a74a8443fc50ab8693810b26ec5a7c",
            headers["Authorization"])
        assertThrows(IllegalArgumentException::class.java) { externalUrl(config.copy(prefix = "../bucket"), id, 0) }
        assertThrows(IllegalArgumentException::class.java) { externalUrl(config.copy(endpoint = "http://example.test"), id, 0) }
        assertThrows(IllegalArgumentException::class.java) { externalUrl(config.copy(endpoint = "https://secret@例子.测试"), id, 0) }
    }

    @Test fun relayUploadDeleteAndConflictsUseEncryptedCatalogAndSeparateCredentials() {
        MockWebServer().use { server ->
            val uploaded = mutableMapOf<String, ByteArray>()
            var row: JSONObject? = null
            val requests = mutableListOf<Pair<String?,String?>>()
            var failDelete = true
            server.dispatcher = object : Dispatcher() {
                override fun dispatch(request: RecordedRequest): MockResponse {
                    if (request.getHeader("Authorization") != "Bearer dragonfox-token") return MockResponse().setResponseCode(403)
                    val method = request.method
                    val target = request.getHeader("X-DF-Target")
                    if (target != null) {
                        if (request.getHeader("X-DF-Authorization") != "Basic dXNlcjpwYXNz") return MockResponse().setResponseCode(400)
                        if (method == "POST") {
                            if (!target.matches(Regex("https://dav[.]example/root/dfx-[a-f0-9]{2}")) ||
                                request.bodySize != 0L) return MockResponse().setResponseCode(400)
                            requests.add(method to target)
                            return MockResponse().setResponseCode(204)
                        }
                        if (!target.matches(Regex("https://dav[.]example/root/dfx-([a-f0-9]{2})/dfx-\\1[a-f0-9]{30}-[0-9]+"))) {
                            return MockResponse().setResponseCode(400)
                        }
                        requests.add(method to target)
                        return when (method) {
                            "PUT" -> { uploaded[target] = request.body.readByteArray(); MockResponse().setResponseCode(204) }
                            "GET" -> MockResponse().setBody(Buffer().write(uploaded.getValue(target)))
                            "DELETE" -> if (failDelete) {
                                failDelete = false
                                MockResponse().setResponseCode(502)
                            } else MockResponse().setResponseCode(if (uploaded.remove(target) == null) 404 else 204)
                            else -> MockResponse().setResponseCode(405)
                        }
                    }
                    if (method == "GET") return MockResponse().setBody(if (row == null) "[]" else JSONArray().put(row).toString())
                    val body = JSONObject(request.body.readUtf8())
                    if (body.keys().asSequence().toSet() != setOf("nonce", "ciphertext", "expected_revision")) {
                        return MockResponse().setResponseCode(400)
                    }
                    if ((row?.getLong("revision") ?: 0) != body.getLong("expected_revision")) return MockResponse().setResponseCode(409)
                    val revision = body.getLong("expected_revision") + 1
                    row = body.put("id", request.path!!.substringAfterLast('/')).put("revision", revision)
                    return MockResponse().setBody("""{"revision":$revision}""")
                }
            }
            val external = libraries(server)
            val initial = ExternalLibrary(name = "Test", endpoint = "https://dav.example/root",
                username = "user", password = "pass", mode = "relay")
            external.save(initial)
            val empty = external.snapshot().keys.single()
            external.upload(empty, "Empty.txt", "text/plain", byteArrayOf().inputStream())
            assertEquals(16, uploaded.values.single().size)
            assertThrows(StatusException::class.java) { external.save(empty.copy(name = "Stale")) }
            val (library, files) = external.snapshot().entries.single()
            assertThrows(IllegalArgumentException::class.java) { external.save(library.copy(endpoint = "https://dav.example/new")) }
            val file = files.single()
            val catalogBytes = WireCrypto.unb64(row!!.getString("ciphertext")).size
            external.download(library, file, ByteArrayOutputStream())
            val failure = assertThrows(ExternalStorageException::class.java) { external.delete(library, file) }
            assertEquals("relay", failure.code)
            assertEquals("DELETE", failure.method)
            val pending = external.snapshot().values.single().single()
            assertTrue(pending.deleting)
            assertTrue(WireCrypto.unb64(row!!.getString("ciphertext")).size <= catalogBytes)
            external.delete(library, pending)
            assertTrue(external.snapshot().values.single().isEmpty())
            assertTrue(uploaded.isEmpty())
            assertEquals(listOf("POST", "PUT", "GET", "DELETE", "DELETE"), requests.map { it.first })
            assertEquals(requests.first().second, requests[1].second!!.substringBeforeLast('/'))
        }
    }
}
