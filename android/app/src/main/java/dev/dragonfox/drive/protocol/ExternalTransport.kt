package dev.dragonfox.drive.protocol

import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import java.io.DataInputStream
import java.io.EOFException
import java.io.IOException
import java.io.InterruptedIOException
import java.net.URI
import java.net.URISyntaxException
import java.net.URLDecoder
import java.security.MessageDigest
import java.time.Instant
import java.time.ZoneOffset
import java.time.format.DateTimeFormatter
import java.util.Locale
import java.util.concurrent.TimeUnit
import javax.crypto.Mac
import javax.crypto.spec.SecretKeySpec
import javax.net.ssl.SSLException

internal const val externalChunkSize = 4 * 1024 * 1024
internal val externalFileId = Regex("[0-9a-f]{32}")
private val regionPattern = Regex("[a-z0-9][a-z0-9-]{0,62}")
private val s3Date = DateTimeFormatter.ofPattern("yyyyMMdd'T'HHmmss'Z'", Locale.ROOT).withZone(ZoneOffset.UTC)

// This client has no DragonFox session, cookies, authentication interceptors, or redirect handling.
private val providerHttp = OkHttpClient.Builder().followRedirects(false).followSslRedirects(false)
    .retryOnConnectionFailure(false).callTimeout(2, TimeUnit.MINUTES).build()

private fun encodeSegment(segment: String): String {
    require(segment.isNotEmpty() && segment != "." && segment != ".." && segment.none { it == '/' || it == '\\' || it.code < 32 || it.code == 127 }) {
        "无效的存储路径"
    }
    val hex = "0123456789ABCDEF"
    return buildString {
        for (byte in segment.toByteArray(Charsets.UTF_8)) {
            val n = byte.toInt() and 255
            val c = n.toChar()
            if (c in 'a'..'z' || c in 'A'..'Z' || c in '0'..'9' || c in "-._~") append(c)
            else { append('%'); append(hex[n ushr 4]); append(hex[n and 15]) }
        }
    }
}

// File IDs are random 128-bit values. Their first byte spreads files over
// 256 buckets and keeps every part of the same file in a single collection.
private fun bucketName(fileId: String): String {
    require(externalFileId.matches(fileId))
    return "dfx-${fileId.take(2)}"
}

internal fun externalUrl(
    library: ExternalLibrary, fileId: String, index: Int, carrier: String = "raw", bucketed: Boolean = false,
): HttpUrl {
    require(externalFileId.matches(fileId) && index >= 0)
    val name = "dfx-$fileId-$index" + Decoration.extension(carrier)
    return if (bucketed) storageUrl(library, bucketName(fileId), name) else storageUrl(library, name)
}

private fun storageUrl(library: ExternalLibrary, vararg suffix: String): HttpUrl {
    val uri = URI(library.endpoint)
    require(uri.scheme.equals("https", ignoreCase = true) && uri.rawAuthority != null &&
        '@' !in uri.rawAuthority && uri.rawQuery == null && uri.rawFragment == null && '\\' !in library.endpoint) {
        "请使用不含凭证、查询参数或片段的 HTTPS 地址"
    }
    val endpoint = library.endpoint.toHttpUrl()
    val path = mutableListOf<String>()
    val basePath = uri.rawPath.orEmpty().trimEnd('/').removePrefix("/")
    if (basePath.isNotEmpty()) {
        path += basePath.split('/').map {
            // URLDecoder processes forms. Preserve a literal plus in a URL path.
            URLDecoder.decode(it.replace("+", "%2B"), "UTF-8")
        }
    }
    when (library.protocol) {
        "webdav" -> require(':' !in library.username && (library.username.isNotEmpty() || library.password.isEmpty())) {
            "无效的 WebDAV 用户名"
        }
        "s3" -> {
            require(library.bucket.isNotBlank() && regionPattern.matches(library.region) &&
                library.accessKey.isNotEmpty() && library.accessKey.none {
                    it.isWhitespace() || it == ',' || it == '/' || it.code < 32 || it.code == 127
                } && library.secretKey.isNotEmpty()) { "请填写有效的 S3 配置" }
            path += library.bucket
            val prefix = library.prefix.trim('/')
            if (prefix.isNotEmpty()) path += prefix.split('/')
        }
        else -> throw IllegalArgumentException("未知的存储协议")
    }
    path += suffix
    return endpoint.newBuilder().encodedPath(path.joinToString("/", prefix = "/", transform = ::encodeSegment)).build()
}

private fun hmac(key: ByteArray, data: String): ByteArray = Mac.getInstance("HmacSHA256").run {
    init(SecretKeySpec(key, "HmacSHA256"))
    doFinal(data.toByteArray(Charsets.UTF_8))
}

private fun sha256(bytes: ByteArray) = WireCrypto.hex(MessageDigest.getInstance("SHA-256").digest(bytes))

internal fun externalHeaders(library: ExternalLibrary, url: HttpUrl, method: String, body: ByteArray?, now: Instant): Map<String, String> {
    if (library.protocol == "webdav") {
        if (library.username.isEmpty()) return emptyMap()
        val basic = WireCrypto.b64("${library.username}:${library.password}".toByteArray(Charsets.UTF_8))
        return mapOf("Authorization" to "Basic $basic")
    }
    val stamp = s3Date.format(now)
    val date = stamp.take(8)
    val payload = sha256(body ?: ByteArray(0))
    val host = URI(url.toString()).rawAuthority
    val signed = "host;x-amz-content-sha256;x-amz-date"
    val headers = "host:$host\nx-amz-content-sha256:$payload\nx-amz-date:$stamp\n"
    val canonical = listOf(method, url.encodedPath, "", headers, signed, payload).joinToString("\n")
    val scope = "$date/${library.region}/s3/aws4_request"
    val message = "AWS4-HMAC-SHA256\n$stamp\n$scope\n" + sha256(canonical.toByteArray(Charsets.UTF_8))
    val day = hmac(("AWS4" + library.secretKey).toByteArray(Charsets.UTF_8), date)
    val region = hmac(day, library.region)
    val service = hmac(region, "s3")
    val signing = hmac(service, "aws4_request")
    val sig = WireCrypto.hex(hmac(signing, message))
    return mapOf(
        "Authorization" to "AWS4-HMAC-SHA256 Credential=${library.accessKey}/$scope, SignedHeaders=$signed, Signature=$sig",
        "x-amz-content-sha256" to payload, "x-amz-date" to stamp,
    )
}

internal const val probePath = "/api/external-libraries/probe/object"
internal fun probeTimeout(method: String) = if (method == "DELETE") 10L else 20L

/** Only show local messages. Never display the target URL, response body or signed headers. */
internal class ExternalStorageException(val method: String, val code: String) : IOException("Storage $method failed") {
    var leftover: String? = null
}

internal val relayStorageCodes = setOf(
    "auth", "forbidden", "path", "missing", "library_missing", "redirect", "timeout", "network",
    "too_large", "quota", "rate_limited", "unsupported", "locked", "provider", "target", "invalid_data"
)

internal fun storageErrorCode(method: String, status: Int): String = when (status) {
    in 300..399 -> "redirect"
    401 -> "auth"
    403 -> "forbidden"
    404 -> if (method == "PUT" || method == "MKCOL") "path" else "missing"
    409 -> "path"
    405, 501 -> "unsupported"
    408, 504 -> "timeout"
    413 -> "too_large"
    423 -> "locked"
    429 -> "rate_limited"
    507 -> "quota"
    else -> "provider"
}

internal class ExternalTransport(private val client: DriveClient, private val provider: OkHttpClient = providerHttp) {
    fun ensureBucket(library: ExternalLibrary, fileId: String) {
        if (library.protocol == "webdav") {
            send(library, "MKCOL", storageUrl(library, bucketName(fileId)), "raw")
        }
    }

    fun transfer(
        library: ExternalLibrary, method: String, fileId: String, index: Int,
        body: ByteArray? = null, expectedBytes: Int = 0, carrier: String = "raw", bucketed: Boolean = false,
    ): ByteArray = send(library, method, externalUrl(library, fileId, index, carrier, bucketed), carrier, body, expectedBytes)

    /** Use a separate namespace so cleanup can never address an actual library object. */
    fun testConnection(library: ExternalLibrary) {
        val carrier = library.decoration?.carrier ?: "raw"
        val name = "dfx-test-" + WireCrypto.hex(WireCrypto.random(16)) + Decoration.extension(carrier)
        val url = try {
            storageUrl(library, name)
        } catch (_: URISyntaxException) {
            throw ExternalStorageException("PUT", "config")
        } catch (_: IllegalArgumentException) {
            throw ExternalStorageException("PUT", "config")
        }
        if (library.mode !in setOf("direct", "relay")) throw ExternalStorageException("PUT", "config")
        val sample = WireCrypto.random(32)
        val data = if (carrier == "raw") sample else
            Decoration.encodePart(carrier, 64 * 1024, sample, library.decoration?.dense == true)
        var failure: Exception? = null
        var cleanup = false
        try {
            send(library, "PUT", url, carrier, body = data, probe = true)
            cleanup = true
            val read = send(library, "GET", url, carrier, expectedBytes = data.size, probe = true)
            if (!read.contentEquals(data)) throw ExternalStorageException("GET", "invalid_data")
        } catch (e: Exception) {
            failure = e
            // A failed response may mean the provider wrote the object but lost the acknowledgement.
            if (e is ExternalStorageException && e.code in setOf("timeout", "network", "provider", "redirect", "invalid_data")) {
                cleanup = true
            }
            throw e
        } finally {
            if (cleanup) try {
                send(library, "DELETE", url, carrier, probe = true)
            } catch (e: Exception) {
                val primary = failure ?: e
                if (primary is ExternalStorageException) primary.leftover = name
                if (failure == null) throw e
                primary.addSuppressed(e)
            }
        }
    }

    private fun send(
        library: ExternalLibrary, method: String, url: HttpUrl, carrier: String,
        body: ByteArray? = null, expectedBytes: Int = 0, probe: Boolean = false,
    ): ByteArray {
        val headers = externalHeaders(library, url, method, body, Instant.now())
        try {
            if (library.mode == "relay") {
                val forwarded = headers.toMutableMap()
                forwarded.remove("Authorization")?.let { forwarded["X-DF-Authorization"] = it }
                forwarded["X-DF-Target"] = url.toString()
                val path = if (probe) probePath else "/api/external-libraries/${library.id}/object"
                val relayMethod = if (method == "MKCOL") "POST" else method
                return client.request(relayMethod, path, body, binary = true, expectedBytes = expectedBytes, relayHeaders = forwarded)
            }
            require(library.mode == "direct")
            val builder = Request.Builder().url(url)
            headers.forEach { (name, value) -> builder.header(name, value) }
            val payload = body?.toRequestBody(Decoration.contentType(carrier).toMediaType())
            val call = provider.newCall(builder.method(method, payload).build())
            if (probe) call.timeout().timeout(probeTimeout(method), TimeUnit.SECONDS)
            call.execute().use { response ->
                // RFC 4918 §9.3.1 returns 405 when the collection already exists.
                if (method == "MKCOL" && response.code == 405) return ByteArray(0)
                if (!response.isSuccessful) throw ExternalStorageException(method, storageErrorCode(method, response.code))
                if (method != "GET") return ByteArray(0)
                val result = response.body ?: throw ExternalStorageException(method, "invalid_data")
                val declared = result.contentLength()
                if (declared != -1L && declared != expectedBytes.toLong()) throw ExternalStorageException(method, "invalid_data")
                val bytes = ByteArray(expectedBytes)
                val data = DataInputStream(result.byteStream())
                data.readFully(bytes)
                if (data.read() != -1) throw ExternalStorageException(method, "invalid_data")
                return bytes
            }
        } catch (e: ExternalStorageException) {
            if (method == "DELETE" && e.code == "missing") return ByteArray(0)
            throw e
        } catch (e: StatusException) {
            // Older relays sent a bare 404 for deleted objects and did not support probes.
            if (!probe && method == "DELETE" && e.status == 404) return ByteArray(0)
            if (e.status == 401) throw e
            throw ExternalStorageException(method, if (e.status == 413) "too_large" else "relay")
        } catch (e: IOException) {
            throw ExternalStorageException(method, when (e) {
                is InterruptedIOException -> "timeout"
                is SSLException -> "tls"
                is EOFException -> "invalid_data"
                else -> "network"
            })
        }
    }
}
