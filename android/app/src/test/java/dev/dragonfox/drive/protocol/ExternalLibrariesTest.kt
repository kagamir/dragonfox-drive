package dev.dragonfox.drive.protocol

import okhttp3.HttpUrl.Companion.toHttpUrl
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
                        if (!target.matches(Regex("https://dav[.]example/root/dfx-[a-f0-9]{32}-[0-9]+")) ||
                            request.getHeader("X-DF-Authorization") != "Basic dXNlcjpwYXNz") return MockResponse().setResponseCode(400)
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
            assertThrows(IllegalArgumentException::class.java) { external.remove(library) }
            assertThrows(IllegalArgumentException::class.java) { external.save(library.copy(endpoint = "https://dav.example/new")) }
            val file = files.single()
            val catalogBytes = WireCrypto.unb64(row!!.getString("ciphertext")).size
            external.download(library, file, ByteArrayOutputStream())
            assertThrows(StatusException::class.java) { external.delete(library, file) }
            val pending = external.snapshot().values.single().single()
            assertTrue(pending.deleting)
            assertTrue(WireCrypto.unb64(row!!.getString("ciphertext")).size <= catalogBytes)
            external.delete(library, pending)
            assertTrue(external.snapshot().values.single().isEmpty())
            assertTrue(uploaded.isEmpty())
            assertEquals(listOf("PUT", "GET", "DELETE", "DELETE"), requests.map { it.first })
        }
    }
}
