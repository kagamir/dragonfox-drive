package dev.dragonfox.drive.protocol

import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import java.io.DataInputStream
import java.io.IOException
import java.net.URI
import java.net.URLDecoder
import java.security.MessageDigest
import java.time.Instant
import java.time.ZoneOffset
import java.time.format.DateTimeFormatter
import java.util.Locale
import java.util.concurrent.TimeUnit
import javax.crypto.Mac
import javax.crypto.spec.SecretKeySpec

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

internal fun externalUrl(library: ExternalLibrary, fileId: String, index: Int, carrier: String = "raw"): HttpUrl {
    require(externalFileId.matches(fileId) && index >= 0)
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
    path += "dfx-$fileId-$index" + Decoration.extension(carrier)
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

internal class ExternalTransport(private val client: DriveClient) {
    fun transfer(
        library: ExternalLibrary, method: String, fileId: String, index: Int,
        body: ByteArray? = null, expectedBytes: Int = 0, carrier: String = "raw"
    ): ByteArray {
        val url = externalUrl(library, fileId, index, carrier)
        val headers = externalHeaders(library, url, method, body, Instant.now())
        if (library.mode == "relay") {
            val forwarded = headers.toMutableMap()
            forwarded.remove("Authorization")?.let { forwarded["X-DF-Authorization"] = it }
            forwarded["X-DF-Target"] = url.toString()
            try {
                return client.request(method, "/api/external-libraries/${library.id}/object", body, binary = true,
                    expectedBytes = expectedBytes, relayHeaders = forwarded)
            } catch (e: StatusException) {
                if (e.status == 404 && method == "DELETE") return ByteArray(0)
                throw e
            }
        }
        require(library.mode == "direct")
        val builder = Request.Builder().url(url)
        headers.forEach { (name, value) -> builder.header(name, value) }
        val payload = body?.toRequestBody(Decoration.contentType(carrier).toMediaType())
        providerHttp.newCall(builder.method(method, payload).build()).execute().use { response ->
            if (!response.isSuccessful && !(method == "DELETE" && response.code == 404)) {
                // Only DragonFox API 401s should invalidate the account session.
                throw IOException("外部存储返回 HTTP ${response.code}")
            }
            if (method != "GET") return ByteArray(0)
            val result = response.body ?: throw IOException("缺少加密文件块")
            val declared = result.contentLength()
            if (declared != -1L && declared != expectedBytes.toLong()) throw IOException("加密文件块长度错误")
            val bytes = ByteArray(expectedBytes)
            val data = DataInputStream(result.byteStream())
            data.readFully(bytes)
            if (data.read() != -1) throw IOException("加密文件块过长")
            return bytes
        }
    }
}
